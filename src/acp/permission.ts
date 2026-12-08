import { randomUUID } from "node:crypto";
import { dirname, relative, resolve, sep } from "node:path";
import type { ResolvePermission } from "../agent/types";
import { updateCommandApproval } from "../permission/command-approvals";
import {
  buildCommandRule,
  commandPatternMatches,
  resolveCommandContext,
  suggestedCommandPattern,
} from "../permission/command-pattern";
import { evaluateRules, pathUnder } from "../permission/evaluator";
import {
  GIT_PERMISSION_LABELS,
  type GitPermissionScope,
  gitGrantRule,
  gitPermissionRequest,
} from "../permission/git";
import { addRule } from "../permission/grant";
import {
  dirEscapesProject,
  realpathWithMissingParents,
  resolveReadTarget,
  resolveToolTargetPath,
} from "../permission/path-guard";
import { persistRule } from "../permission/persist";
import type { PermissionRule } from "../permission/types";
import { PATH_WRITING_TOOLS, type PermissionRules } from "../permission/types";
import type { ToolAuthorization } from "../tools/types";
import { toolKind } from "./event-bridge";

export interface PermissionClient {
  elicitCommandPattern?(req: { sessionId: string; toolCallId?: string; pattern: string }): Promise<{
    action: string;
    content?: unknown;
  }>;
  requestPermission(req: {
    sessionId: string;
    toolCall: object;
    options: { optionId: string; name: string; kind: string }[];
  }): Promise<{ outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } }>;
}

/** Session-scoped, in-memory permission grants for one ACP session.
 *  `tools`: whole-tool grants (bash/non-write tools chosen via "Always allow").
 *  `prefixes`: absolute, symlink-resolved directories granted for edits ("Always allow edits in <dir>"). */
export interface SessionGrants {
  commandRules?: PermissionRule[];
  tools: Set<string>;
  prefixes: string[];
  /** Exact-match session denials recorded by "Always reject" (tool + serialized args). */
  denials: { tool: string; argsPattern: string }[];
  /** Exact command + resolved cwd grants; never shell-prefix matches. */
  bashCommands: { command: string; cwd: string }[];
  /** Scoped low-effect client jobs approved by the ACP client for this session. */
  jobScopes: ToolAuthorization[];
}

const ALLOW_ONCE = { optionId: "allow_once", name: "Allow once", kind: "allow_once" };
const ALLOW_ALWAYS = { optionId: "allow_always", name: "Always allow", kind: "allow_always" };
const REJECT_ONCE = { optionId: "reject_once", name: "Reject", kind: "reject_once" };
const REJECT_ALWAYS = { optionId: "reject_always", name: "Always reject", kind: "reject_always" };

function jobScopeMatches(grant: ToolAuthorization, request: ToolAuthorization): boolean {
  return (
    grant.type === "client_job" &&
    request.type === "client_job" &&
    grant.kind === request.kind &&
    grant.effect === request.effect &&
    grant.target === request.target &&
    request.limits.timeoutMs <= grant.limits.timeoutMs &&
    request.limits.maxOutputBytes <= grant.limits.maxOutputBytes &&
    request.limits.maxArtifactBytes <= grant.limits.maxArtifactBytes
  );
}

function jobScopeOptionName(authorization: ToolAuthorization): string {
  const target = authorization.target
    ? ` for ${authorization.target.replace(/\s+/g, " ").slice(0, 80)}`
    : "";
  return `Always allow ${authorization.kind} ${authorization.effect}${target} within these budgets this session`;
}

/** Project-relative display for the grant button (e.g. "src/"). Falls back to the absolute dir
 *  if it somehow lands outside the project (symlink edge); always ends with a separator. */
function displayDir(projectDir: string, dir: string): string {
  const rel = relative(projectDir, dir);
  const base = rel === "" ? "." : rel.startsWith("..") ? dir : rel;
  return base.endsWith(sep) ? base : base + sep;
}

/** Route a cleetus permission check out to the ACP client. A whole-tool grant (`grants.tools`)
 *  or a path-prefix grant (`grants.prefixes`, for path-writing tools) short-circuits to `allow`.
 *  An in-tree writer is offered a directory-scoped "Always allow edits in <dir>" grant instead of
 *  a whole-tool grant; an out-of-tree writer (or one with no usable target) is offered allow-once
 *  only; non-writers keep the original four options. */
export interface AcpPermissionOpts {
  commandRules?: PermissionRule[];
  shellIdentity?: () => Promise<string>;
  globalPath?: string;
  signal?: AbortSignal;
  /** Persisted rules loaded per session cwd (cached by `makeRulesForCwd`) and kept in sync at
   *  runtime as decisions are saved. Denies and explicitly scoped command approvals are honored;
   *  legacy whole-tool allows still require client consent. */
  rules?: PermissionRules;
  /** Project permissions.yaml path; when set, "Always reject" persists the deny rule. */
  persistPath?: string;
  /** Global config file identifying the external trust store for saved project decisions. */
  globalConfigPath?: string;
  trustGlobalWorkspace?: boolean;
  /** Silently-degraded sandbox consent state. When set and un-acked, the first bash prompt
   *  carries the degradation warning; any approval acknowledges it (persisted by the caller). */
  degraded?: { acked: boolean; persistAck: () => void };
  /** Skip ordinary tool prompts after checking denies. Client jobs retain their consent contract. */
  permissionsDisabled?: boolean;
}

export function makeAcpResolvePermission(
  client: PermissionClient,
  sessionId: string,
  grants: SessionGrants,
  projectDir: string,
  opts: AcpPermissionOpts = {},
): ResolvePermission {
  return async ({ toolCallId, tool, args, argsSummary, authorization }) => {
    const gitRequest = gitPermissionRequest(tool, args);
    if (tool === "git" && !gitRequest) return "deny";
    const commandContext =
      tool === "bash" && opts.shellIdentity
        ? await resolveCommandContext(args, projectDir, await opts.shellIdentity())
        : undefined;
    const commandRules = opts.commandRules ?? grants.commandRules ?? [];
    const checkSignal = () => {
      if (opts.signal?.aborted)
        throw opts.signal.reason ?? new Error("Permission request cancelled");
    };
    checkSignal();
    // 1. Session denial (exact tool + args match recorded by an earlier "Always reject") wins
    //    outright — no rule lookup, no prompt.
    if (grants.denials.some((d) => d.tool === tool && d.argsPattern === argsSummary)) {
      return "deny";
    }

    // 2. Resolve the tool's target path — writers via resolveToolTargetPath (also used below for
    //    the prefix-grant check and the prompt's toolCall.locations); reads via resolveReadTarget
    //    so a persisted pathPrefix deny rule on a read is honored too (matches the TUI).
    const isWriter = PATH_WRITING_TOOLS.has(tool);
    const target = isWriter ? await resolveToolTargetPath(tool, args, projectDir) : null;
    const ruleTarget = isWriter
      ? (target ?? undefined)
      : ((await resolveReadTarget(tool, args, projectDir))?.target ?? undefined);

    // 3. A persisted DENY rule wins over any session grant — deny must always beat allow.
    //    Legacy allow outcomes do not bypass the ACP client consent surface.
    const ruled = opts.rules
      ? evaluateRules(
          opts.rules,
          tool,
          argsSummary,
          ruleTarget,
          authorization,
          commandContext,
          gitRequest,
        )
      : null;
    const sessionCommandDecision = evaluateRules(
      { project: commandRules, global: [] },
      tool,
      argsSummary,
      undefined,
      undefined,
      commandContext,
      gitRequest,
    );
    if (ruled === "deny" || sessionCommandDecision === "deny") {
      return "deny";
    }

    // Only the new explicitly scoped command rules auto-allow from disk. Legacy whole-tool
    // allows retain the existing ACP client approval contract.
    const savedCommandRules = opts.rules
      ? {
          project: opts.rules.project.filter(
            (r) => r.commandPattern !== undefined || r.gitScope !== undefined,
          ),
          global: opts.rules.global.filter(
            (r) => r.commandPattern !== undefined || r.gitScope !== undefined,
          ),
        }
      : undefined;
    const savedCommandDecision = savedCommandRules
      ? evaluateRules(
          savedCommandRules,
          tool,
          argsSummary,
          undefined,
          undefined,
          commandContext,
          gitRequest,
        )
      : null;
    const needsCommandConsent = tool === "bash" && opts.degraded != null && !opts.degraded.acked;
    if (
      !needsCommandConsent &&
      (sessionCommandDecision === "allow" ||
        (ruled === "allow" && savedCommandDecision === "allow"))
    )
      return "allow";

    if (opts.permissionsDisabled && tool !== "job_start") return "allow";

    // Client jobs must carry validated structured authority. A scoped grant covers only the same
    // kind/effect/target and budgets no larger than those the client already approved.
    if (tool === "job_start") {
      if (authorization?.type !== "client_job") return "deny";
      if (grants.jobScopes.some((grant) => jobScopeMatches(grant, authorization))) return "allow";
    }

    // 4. Whole-tool session grant ("Always allow" on a non-writer).
    if (tool !== "job_start" && grants.tools.has(tool)) return "allow";

    const shellArgs = args as { command?: unknown; cwd?: unknown } | null;
    const command = typeof shellArgs?.command === "string" ? shellArgs.command : null;
    const cwd = await realpathWithMissingParents(
      resolve(projectDir, typeof shellArgs?.cwd === "string" ? shellArgs.cwd : "."),
    );
    if (
      tool === "bash" &&
      command !== null &&
      grants.bashCommands.some((grant) => grant.command === command && grant.cwd === cwd)
    ) {
      return "allow";
    }

    // 5. Directory-prefix session grant ("Always allow edits in <dir>").
    if (target != null && grants.prefixes.some((p) => pathUnder(target, p))) return "allow";

    // Offer the directory grant only for an in-tree writer; out-of-tree writers get allow-once
    // only (no "always" of any kind); non-writers keep the original four options.
    let options: { optionId: string; name: string; kind: string }[];
    const gitOptions = new Map<
      string,
      { grant: GitPermissionScope; scope: "session" | "project" }
    >();
    let grantDir: string | null = null;
    if (gitRequest) {
      options = [ALLOW_ONCE];
      for (const grant of ["exact", gitRequest.group, "all"] as const) {
        const label = GIT_PERMISSION_LABELS[grant];
        const detail = grant === "all" ? " · includes destructive operations" : "";
        const sessionId = `allow_git_${grant}_session`;
        gitOptions.set(sessionId, { grant, scope: "session" });
        options.push({
          optionId: sessionId,
          name: `Allow ${label} this session${detail}`,
          kind: "allow_always",
        });
        if (opts.persistPath && opts.rules) {
          const projectId = `allow_git_${grant}_project`;
          gitOptions.set(projectId, { grant, scope: "project" });
          options.push({
            optionId: projectId,
            name: `Save project approval for ${label}${detail}`,
            kind: "allow_always",
          });
        }
      }
      options.push(REJECT_ONCE, { ...REJECT_ALWAYS, name: "Always reject this exact Git command" });
    } else if (
      isWriter &&
      target != null &&
      !(await dirEscapesProject(dirname(target), projectDir))
    ) {
      grantDir = dirname(target);
      options = [
        ALLOW_ONCE,
        {
          optionId: "allow_dir",
          name: `Always allow edits in ${displayDir(projectDir, grantDir)}`,
          kind: "allow_always",
        },
        REJECT_ONCE,
        REJECT_ALWAYS,
      ];
    } else if (isWriter) {
      options = [ALLOW_ONCE, REJECT_ONCE, REJECT_ALWAYS];
    } else if (tool === "bash") {
      options = [
        ALLOW_ONCE,
        {
          optionId: "allow_bash_exact",
          name: `Always allow this exact command in ${cwd}`,
          kind: "allow_always",
        },
        REJECT_ONCE,
        REJECT_ALWAYS,
      ];
    } else if (tool === "job_start" && authorization?.type === "client_job") {
      options =
        authorization.effect === "read" || authorization.effect === "passive_network"
          ? [
              ALLOW_ONCE,
              {
                optionId: "allow_job_scope",
                name: jobScopeOptionName(authorization),
                kind: "allow_always",
              },
              REJECT_ONCE,
              REJECT_ALWAYS,
            ]
          : [ALLOW_ONCE, REJECT_ONCE, REJECT_ALWAYS];
    } else {
      options = [ALLOW_ONCE, ALLOW_ALWAYS, REJECT_ONCE, REJECT_ALWAYS];
    }

    const suggested = commandContext ? suggestedCommandPattern(commandContext.command) : null;
    if (tool === "bash" && commandContext) {
      const choices = [];
      if (suggested) {
        const scope = ` in ${commandContext.cwd} using ${commandContext.shell}`;
        choices.push({
          optionId: "allow_command_session",
          name: `Allow ${suggested}${scope} this session`,
          kind: "allow_always",
        });
        if (opts.persistPath && opts.rules)
          choices.push({
            optionId: "allow_command_project",
            name: `Save project approval: ${suggested}${scope}`,
            kind: "allow_always",
          });
      }
      if (client.elicitCommandPattern)
        choices.push({
          optionId: "edit_command_pattern",
          name: "Edit command approval pattern… (confirmation follows)",
          kind: "allow_once",
        });
      options.splice(2, 0, ...choices);
    }

    // Surface the resolved absolute target so the client can show *where* a write lands
    // (ACP's toolCall.locations). Non-write tools have no single location and send none.
    const needsConsent = tool === "bash" && opts.degraded != null && !opts.degraded.acked;
    const title = needsConsent
      ? `⚠ UNSANDBOXED HOST — no sandbox available; .git/.cleetus/secret dirs are NOT protected. Approving acknowledges this permanently. ${argsSummary}`
      : argsSummary;
    const toolCall: {
      toolCallId: string;
      title: string;
      kind: string;
      status: "pending";
      rawInput: unknown;
      locations?: { path: string }[];
    } = {
      // AgentRuntime always supplies the provider's call ID. The fallback keeps this public
      // resolver wire-valid for embedders that still use the older ResolvePermission shape.
      toolCallId: toolCallId?.trim() || randomUUID(),
      title,
      kind: toolKind(tool),
      status: "pending",
      rawInput: args,
    };
    if (target != null) toolCall.locations = [{ path: target }];
    const { outcome } = await client.requestPermission({
      sessionId,
      toolCall,
      options: options.map((o) => ({ ...o })),
    });
    checkSignal();
    if (outcome.outcome === "cancelled") return "deny";
    const chosen = outcome.optionId;
    if (!options.some((option) => option.optionId === chosen)) return "deny";
    const gitOption = gitOptions.get(chosen);
    if (gitOption && gitRequest) {
      await updateCommandApproval(
        { ...opts, sessionRules: commandRules, projectDir },
        gitGrantRule(gitRequest, gitOption.grant),
        gitOption.scope,
      );
      if (gitOption.scope === "session" && !opts.commandRules) grants.commandRules = commandRules;
      checkSignal();
      return "allow";
    }
    if (
      chosen === "allow_command_session" ||
      chosen === "allow_command_project" ||
      chosen === "edit_command_pattern"
    ) {
      if (!commandContext) return "deny";
      let pattern = suggested;
      let scope: "session" | "project" | "global" =
        chosen === "allow_command_project" ? "project" : "session";
      if (chosen === "edit_command_pattern") {
        const response = await client.elicitCommandPattern!({
          sessionId,
          toolCallId,
          pattern: suggested ?? commandContext.command,
        });
        checkSignal();
        if (response.action !== "accept") return "deny";
        const content = response.content as { pattern?: unknown; scope?: unknown } | null;
        if (
          typeof content?.pattern !== "string" ||
          typeof content.scope !== "string" ||
          !["session", "project", "global"].includes(content.scope)
        )
          return "deny";
        pattern = content.pattern;
        scope = content.scope as typeof scope;
        const rule = buildCommandRule(pattern, commandContext);
        if (!rule || !commandPatternMatches(pattern, commandContext.command)) return "deny";
        const confirmation = await client.requestPermission({
          sessionId,
          toolCall,
          options: [
            {
              optionId: "confirm_command_pattern",
              name: `Allow ${pattern} in ${commandContext.cwd} using ${commandContext.shell} (${scope})`,
              kind: "allow_always",
            },
            REJECT_ONCE,
          ],
        });
        checkSignal();
        if (
          confirmation.outcome.outcome !== "selected" ||
          confirmation.outcome.optionId !== "confirm_command_pattern"
        )
          return "deny";
      }
      const rule = pattern ? buildCommandRule(pattern, commandContext) : null;
      if (!rule || !commandPatternMatches(pattern!, commandContext.command)) return "deny";
      await updateCommandApproval({ ...opts, sessionRules: commandRules, projectDir }, rule, scope);
      checkSignal();
      if (needsConsent) {
        opts.degraded!.persistAck();
        opts.degraded!.acked = true;
      }
      return "allow";
    }
    if (
      needsConsent &&
      (chosen === "allow_once" ||
        chosen === "allow_bash_exact" ||
        chosen === "allow_dir" ||
        chosen === "allow_always")
    ) {
      opts.degraded!.acked = true;
      opts.degraded!.persistAck();
    }
    switch (outcome.optionId) {
      case "allow_dir":
        if (grantDir != null) grants.prefixes.push(grantDir);
        return "allow";
      case "allow_bash_exact": {
        if (tool !== "bash") return "deny"; // rogue echo guard
        if (command?.trim()) grants.bashCommands.push({ command, cwd });
        return "allow";
      }
      case "allow_job_scope": {
        if (
          tool !== "job_start" ||
          authorization?.type !== "client_job" ||
          (authorization.effect !== "read" && authorization.effect !== "passive_network")
        ) {
          return "deny";
        }
        grants.jobScopes.push(authorization);
        return "allow";
      }
      case "allow_always":
        // Never offered to writers or bash; a rogue client echo must not blanket-grant.
        if (isWriter || tool === "bash" || tool === "job_start") return "deny";
        grants.tools.add(tool);
        return "allow";
      case "allow_once":
        return "allow";
      case "reject_always": {
        const rule = gitRequest
          ? gitGrantRule(gitRequest, "exact")
          : { tool, argsPattern: argsSummary };
        if (gitRequest) {
          addRule({ project: commandRules, global: [] }, "project", rule, "deny");
          if (!opts.commandRules) grants.commandRules = commandRules;
        } else grants.denials.push({ tool, argsPattern: argsSummary });
        // Mirror the persisted rule in the live rules object so evaluation, session state, and
        // disk agree within this process (deny-only — ACP never auto-allows from rules).
        if (opts.rules) addRule(opts.rules, "project", rule, "deny");
        if (opts.persistPath) {
          try {
            await persistRule(
              opts.persistPath,
              { ...rule, decision: "deny" },
              opts.globalConfigPath
                ? {
                    projectDir,
                    globalPath: opts.globalConfigPath,
                    trustGlobalWorkspace: opts.trustGlobalWorkspace,
                  }
                : undefined,
            );
          } catch {
            // persistence is best-effort; the session denial above still holds
          }
        }
        return "deny";
      }
      default:
        return "deny";
    }
  };
}
