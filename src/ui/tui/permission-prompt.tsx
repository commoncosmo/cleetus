import { Box, Text, useInput, useStdout } from "ink";
import { useEffect, useRef, useState } from "react";
import stringWidth from "string-width";
import type { CommandContext } from "../../permission/command-pattern";
import {
  GIT_PERMISSION_DETAILS,
  GIT_PERMISSION_LABELS,
  type GitPermissionRequest,
  type GitPermissionScope,
  gitGrantRule,
} from "../../permission/git";
import { PATH_READING_TOOLS, type PermissionRule } from "../../permission/types";
import { useTheme } from "../theme";
import { type Buffer, backspace, fromText, insert, left, right } from "./editor";
import { buildGrantRule, defaultGrantInput, readEscapeQuickGrant } from "./permission-grant";
import { useTerminalRows } from "./use-terminal-rows";

export type PermissionAction =
  | "allow_once"
  | "deny"
  | "allow_project"
  | "allow_global"
  | {
      kind: "grant";
      rule: Omit<PermissionRule, "decision">;
      scope: "session" | "project" | "global";
      decision: "allow" | "deny";
    };

export interface PermissionPromptProps {
  commandContext?: CommandContext;
  gitRequest?: GitPermissionRequest;
  tool: string;
  summary: string;
  /** Complete instruction shown in a paged viewport; never used for permission-rule matching. */
  details?: string;
  /** Resolved target path for write tools (enables the directory-broaden option). */
  targetPath?: string;
  /** Out-of-project READ prompt: [a]/[g] quick-grant a directory-scoped pathPrefix rule via
   *  readEscapeQuickGrant instead of the whole-tool allow_project/allow_global path — a plain
   *  "allow" here must never persist as "allow this tool everywhere". The "never" [!] flow IS
   *  offered here (a pathPrefix deny is safe — deny-beats-allow, Task 7). */
  readEscape?: boolean;
  /** Out-of-tree WRITE prompt (forced despite no targetPath — see cleetus.ts): that prompt's
   *  grant machinery is deliberately suppressed (no directory-broaden, no persisted rule), so
   *  the "never" [!] flow is not offered there either. */
  escapes?: boolean;
  onResolve: (action: PermissionAction) => void | Promise<void>;
}

export function editedPermissionGrant(
  tool: string,
  edited: string,
  decision: "allow" | "deny",
  scope: "session" | "project" | "global",
  commandContext?: CommandContext,
): PermissionAction | null {
  const rule = buildGrantRule(tool, edited, commandContext);
  if (!rule) return null;
  return { kind: "grant", rule, scope, decision };
}

/** Keep printable input only (Ink hands through raw control bytes). */
function printable(s: string): string {
  let out = "";
  for (const ch of s) if (ch.codePointAt(0)! >= 0x20) out += ch;
  return out;
}

/** Page visual rows so long instructions and long individual lines remain fully inspectable. */
export function permissionDetailPage(text: string, width: number, height: number, page: number) {
  const columns = Math.max(2, Math.floor(width));
  const rows: string[] = [];
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  let clean = "";
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (ch === "\n") clean += ch;
    else if (ch === "\t") clean += "  ";
    else if (code >= 0x20 && (code < 0x7f || code > 0x9f)) clean += ch;
  }
  for (const logical of clean.split("\n")) {
    let line = "";
    let used = 0;
    for (const { segment } of segments.segment(logical)) {
      const cells = stringWidth(segment);
      if (line && used + cells > columns) {
        rows.push(line);
        line = "";
        used = 0;
      }
      line += segment;
      used += cells;
    }
    rows.push(line);
  }
  const size = Math.max(1, Math.floor(height));
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const current = Math.max(0, Math.min(pages - 1, page));
  return { rows: rows.slice(current * size, (current + 1) * size), page: current, pages };
}

export function PermissionPrompt({
  tool,
  commandContext,
  gitRequest,
  summary,
  details,
  targetPath,
  readEscape,
  escapes,
  onResolve,
}: PermissionPromptProps) {
  const t = useTheme();
  const { stdout } = useStdout();
  const terminalRows = useTerminalRows();
  const detailHeight = Math.max(1, Math.min(8, terminalRows - 18));
  const [detailPageIndex, setDetailPageIndex] = useState(0);
  useEffect(() => {
    if (details !== undefined) setDetailPageIndex(0);
  }, [details]);
  const detailPage = details
    ? permissionDetailPage(
        details,
        Math.max(1, (stdout?.columns ?? 80) - 6),
        detailHeight,
        detailPageIndex,
      )
    : null;
  const broadenPrefill =
    tool === "bash"
      ? (commandContext?.command ?? null)
      : defaultGrantInput(tool, summary, targetPath);
  const [step, setStep] = useState<"main" | "edit" | "scope" | "git-scope">("main");
  const [gitScope, setGitScope] = useState<GitPermissionScope>("exact");
  const [buf, setBuf] = useState<Buffer>(() => fromText(broadenPrefill ?? ""));
  const [ruleDecision, setRuleDecision] = useState<"allow" | "deny">("allow");
  const [error, setError] = useState<string>();
  const [resolutionError, setResolutionError] = useState<string>();
  const resolving = useRef(false);

  const resolve = async (action: PermissionAction) => {
    resolving.current = true;
    setResolutionError(undefined);
    try {
      await onResolve(action);
    } catch (cause) {
      setResolutionError(cause instanceof Error ? cause.message : String(cause));
      setStep("main");
    } finally {
      resolving.current = false;
    }
  };

  const resolveEdited = (scope: "session" | "project" | "global") => {
    const action = editedPermissionGrant(tool, buf.text, ruleDecision, scope, commandContext);
    if (action) void resolve(action);
    else {
      setError(
        "Use a matching simple-command pattern with a fixed executable and dispatcher subcommand; shell expressions require approval each time.",
      );
      setStep("edit");
    }
  };

  const isReadTool = PATH_READING_TOOLS.has(tool);
  const broadenLabel =
    tool === "bash"
      ? "[e]dit command → allow"
      : isReadTool
        ? "[d]ir → allow reads under a directory"
        : "[d]ir → allow edits in a directory";
  const broadenKey = tool === "bash" ? "e" : "d";
  // The out-of-tree write prompt's grant machinery is deliberately suppressed (unchanged);
  // the "never" flow rides the same persist path so it is withheld there too. Out-of-project
  // READ prompts (readEscape) DO offer it: a pathPrefix deny ("never read from this path") is
  // safe and part of the feature's decision-fatigue goal (deny-beats-allow, Task 7).
  const neverOffered = !escapes;

  useInput((char, key) => {
    if (resolving.current) return;
    if (step === "main") {
      if (detailPage && (key.upArrow || key.pageUp)) {
        setDetailPageIndex((page) => Math.max(0, Math.min(page, detailPage.pages - 1) - 1));
      } else if (detailPage && (key.downArrow || key.pageDown)) {
        setDetailPageIndex((page) => Math.min(detailPage.pages - 1, page + 1));
      } else if (char === "y") void resolve("allow_once");
      else if (char === "n") void resolve("deny");
      else if (gitRequest) {
        if (char === "1" || char === "2" || char === "3" || char === "!") {
          setRuleDecision(char === "!" ? "deny" : "allow");
          setGitScope(char === "2" ? gitRequest.group : char === "3" ? "all" : "exact");
          setStep("git-scope");
        }
      } else if (char === "a" || char === "g") {
        if (readEscape) {
          // Out-of-project read: [a]/[g] must never persist a whole-tool allow. Quick-grant
          // is scoped to the same directory the [d]ir broaden flow would produce; if no
          // prefill can be derived, fall back to a one-time allow (nothing persisted).
          const rule = readEscapeQuickGrant(tool, summary, targetPath);
          if (rule)
            void resolve({
              kind: "grant",
              rule,
              scope: char === "a" ? "project" : "global",
              decision: "allow",
            });
          else void resolve("allow_once");
        } else {
          void resolve(char === "a" ? "allow_project" : "allow_global");
        }
      } else if (broadenPrefill && char === broadenKey) {
        setRuleDecision("allow");
        setStep("edit");
      } else if (neverOffered && char === "!") {
        setRuleDecision("deny");
        setStep(broadenPrefill ? "edit" : "scope");
      }
      return;
    }
    if (step === "git-scope" && gitRequest) {
      if (key.escape) setStep("main");
      else if (char === "s" || char === "a" || char === "g") {
        void resolve({
          kind: "grant",
          rule: gitGrantRule(gitRequest, gitScope),
          scope: char === "s" ? "session" : char === "a" ? "project" : "global",
          decision: ruleDecision,
        });
      }
      return;
    }
    if (step === "edit") {
      if (key.escape) setStep("main");
      else if (key.return) {
        if (ruleDecision === "deny") resolveEdited("project");
        else setStep("scope");
      } else if (ruleDecision === "deny" && key.ctrl && char === "g") {
        resolveEdited("global");
      } else if (key.leftArrow) setBuf(left);
      else if (key.rightArrow) setBuf(right);
      else if (key.backspace || key.delete) setBuf(backspace);
      else if (char && !key.ctrl && !key.meta) {
        const text = printable(char);
        if (text) setBuf((b) => insert(b, text));
      }
      return;
    }
    // step === "scope"
    if (key.escape) setStep(broadenPrefill ? "edit" : "main");
    else if (char === "a" || char === "g" || (tool === "bash" && char === "s")) {
      if (ruleDecision === "deny" && !broadenPrefill) {
        void resolve({
          kind: "grant",
          rule: { tool },
          scope: char === "a" ? "project" : "global",
          decision: "deny",
        });
      } else resolveEdited(char === "s" ? "session" : char === "a" ? "project" : "global");
    }
  });

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={t.warning} paddingX={1}>
      <Text bold color={t.warning}>
        {tool === "task" ? "Launch subagent" : "Permission requested"}
      </Text>
      <Text>
        Tool: <Text bold>{tool}</Text>
      </Text>
      <Text>{summary}</Text>
      {resolutionError && <Text color={t.error}>Permission action failed. {resolutionError}</Text>}
      {step === "main" && detailPage && (
        <>
          <Box flexDirection="column" height={detailHeight} overflow="hidden">
            <Text wrap="truncate">{detailPage.rows.join("\n")}</Text>
          </Box>
          <Text color={t.dim}>
            Details {detailPage.page + 1}/{detailPage.pages} · [↑/↓ or PgUp/PgDn] page
          </Text>
        </>
      )}
      {step === "main" && gitRequest && (
        <Box marginTop={1} flexDirection="column">
          <Text>[y] Allow once · [n] Deny · [!] Save exact deny</Text>
          <Text>[1] {GIT_PERMISSION_LABELS.exact}</Text>
          <Text>[2] {GIT_PERMISSION_LABELS[gitRequest.group]}</Text>
          {gitRequest.group === "normal" && (
            <Box marginLeft={4}>
              <Text color={t.dim}>{GIT_PERMISSION_DETAILS.normal}</Text>
            </Box>
          )}
          <Text>[3] {GIT_PERMISSION_LABELS.all} · includes destructive operations</Text>
        </Box>
      )}
      {step === "git-scope" && gitRequest && (
        <Box marginTop={1} flexDirection="column">
          <Text>
            {ruleDecision === "deny" ? "Deny" : "Allow"}{" "}
            {GIT_PERMISSION_LABELS[gitScope].toLowerCase()}
          </Text>
          {gitScope !== "exact" && <Text color={t.dim}>{GIT_PERMISSION_DETAILS[gitScope]}</Text>}
          <Text>[s] This launch · [a] Save for project · [g] Save globally · [Esc] Back</Text>
        </Box>
      )}
      {step === "main" && !gitRequest && (
        <Box marginTop={1} flexDirection="column">
          <Text>
            [<Text color={t.success}>y</Text>]{tool === "task" ? " launch once " : "es "}[
            <Text color={t.error}>n</Text>]{tool === "task" ? " deny " : "o "}[
            <Text color={t.accent}>a</Text>]llow project [<Text color={t.accentAlt}>g</Text>]lobal
          </Text>
          {tool === "task" && (
            <Text color={t.dim}>
              Project/global grants allow future task launches, regardless of instruction.
            </Text>
          )}
          {readEscape && broadenPrefill && (
            <Text color={t.dim}>allow persists: reads under {broadenPrefill}</Text>
          )}
          {broadenPrefill && <Text color={t.dim}>{broadenLabel}</Text>}
          {neverOffered && (
            <Text color={t.dim}>
              [<Text color={t.error}>!</Text>] never (persist a deny rule)
            </Text>
          )}
        </Box>
      )}
      {step === "edit" && (
        <Box marginTop={1} flexDirection="column">
          <Text color={t.dim}>
            {ruleDecision === "deny"
              ? tool === "bash"
                ? "Deny command pattern (* matches arguments):"
                : "Deny under:"
              : tool === "bash"
                ? "Allow command pattern (* matches arguments):"
                : isReadTool
                  ? "Allow reads under:"
                  : "Allow all edits under:"}
          </Text>
          <Text>
            {"> "}
            {buf.text.slice(0, buf.cursor)}
            <Text color={t.accent}>▏</Text>
            {buf.text.slice(buf.cursor)}
          </Text>
          {error && <Text color={t.error}>{error}</Text>}
          <Text color={t.dim}>
            {ruleDecision === "deny"
              ? "[Enter] save project deny · [Ctrl+G] save global deny · [Esc] cancel"
              : "[Enter] continue · [Esc] cancel"}
          </Text>
        </Box>
      )}
      {step === "scope" && (
        <Box marginTop={1} flexDirection="column">
          <Text>
            {ruleDecision === "deny"
              ? `Never allow: ${broadenPrefill ? buf.text : tool}`
              : tool === "bash"
                ? `Allow command pattern: ${buf.text} · cwd: ${commandContext?.cwd} · shell: ${commandContext?.shell}`
                : isReadTool
                  ? `Allow reads under: ${buf.text}`
                  : `Allow edits under: ${buf.text}`}
          </Text>
          <Text>
            {ruleDecision === "deny" ? (
              <>
                {tool === "bash" && "[s]ession "}[<Text color={t.accent}>a</Text>] save project deny
                [<Text color={t.accentAlt}>g</Text>] save global deny · [Esc] back
              </>
            ) : (
              <>
                {tool === "bash" && "[s]ession "}[<Text color={t.accent}>a</Text>]llow project [
                <Text color={t.accentAlt}>g</Text>
                ]lobal · [Esc] back
              </>
            )}
          </Text>
        </Box>
      )}
    </Box>
  );
}
