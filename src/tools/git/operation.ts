import { devNull } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { GIT_OPERATIONS, type GitOperation } from "../../git/operations";
import { shellJoin } from "../../git/quote";
import { runGit } from "../../git/run";
import { isPathWithin } from "../../lib/paths";
import { realpathWithMissingParents } from "../../permission/path-guard";
import type { Sandbox } from "../../sandbox/types";
import type { Tool, ToolContext, ToolResult } from "../types";
import { capOutput, runFailure, sandboxFailure, toolFail } from "./shared";

interface OperationArgs {
  operation: GitOperation;
  target?: string;
  repository?: string;
}

function gitArguments({ operation, target, repository }: OperationArgs): string[] | null {
  if (
    (target !== undefined && typeof target !== "string") ||
    (repository !== undefined && typeof repository !== "string")
  )
    return null;
  if (operation === "clone") {
    // Supported remote transports only. Disallow remote helpers and URLs with embedded passwords.
    if (
      !target ||
      !repository ||
      [...target, ...repository].some((ch) => {
        const code = ch.charCodeAt(0);
        return code < 32 || (code >= 127 && code <= 159);
      }) ||
      !/^(?:(?:https|ssh):\/\/[^\s]+|[\w.-]+@[\w.-]+:[^\s]+)$/.test(repository)
    )
      return null;
    if (repository.includes("://")) {
      try {
        const url = new URL(repository);
        if (url.password || (url.protocol === "https:" && url.username)) return null;
      } catch {
        return null;
      }
    }
    return ["clone", "--no-recurse-submodules", "--", repository, target];
  }
  if (repository !== undefined) return null;
  if (operation === "pull") {
    return target === undefined
      ? ["pull", "--ff-only", "--no-rebase", "--no-recurse-submodules"]
      : null;
  }
  if (target !== undefined && !/^[\w.][\w./-]*$/.test(target)) return null;
  if (operation === "fetch")
    return ["fetch", "--no-recurse-submodules", ...(target ? ["--", target] : [])];
  if (!target) return null;
  switch (operation) {
    case "checkout":
      return ["switch", "--no-guess", "--no-recurse-submodules", "--", target];
    case "merge":
      return ["merge", "--no-edit", "--", target];
    case "delete_branch":
      return ["branch", "--delete", "--", target];
    default:
      return null;
  }
}

export class GitOperationTool implements Tool {
  name = "git";
  mutates = true;
  description =
    "Run a Git operation with structured arguments. Clone an HTTPS/SSH repository into a project subdirectory, " +
    "fetch updates, fast-forward pull, check out an existing local branch, merge a ref, or delete a merged local branch. " +
    "Use git_branch to create a branch and the other dedicated Git tools for staging, commits, and pushes.";
  parameters = {
    type: "object",
    properties: {
      operation: { type: "string", enum: [...GIT_OPERATIONS] },
      target: {
        type: "string",
        description:
          "Clone destination, optional fetch remote, or the branch/ref to check out, merge, or delete.",
      },
      repository: { type: "string", description: "HTTPS or SSH repository URL, for clone only." },
    },
    required: ["operation"],
    additionalProperties: false,
  };

  constructor(private readonly sandbox: Sandbox) {}

  serialize(args: unknown): string {
    const input = args as OperationArgs;
    const argv = gitArguments(input);
    return argv ? shellJoin(["git", ...argv]) : `git ${input.operation}`;
  }

  async run(args: unknown, ctx: ToolContext): Promise<ToolResult> {
    const input = args as OperationArgs;
    const argv = gitArguments(input);
    if (!argv) return toolFail("Provide the supported arguments for this Git operation.");
    try {
      if (input.operation === "clone") {
        const root = await realpathWithMissingParents(ctx.projectDir);
        const target = await realpathWithMissingParents(resolve(root, input.target!));
        const subpath = relative(root, target);
        if (
          isAbsolute(input.target!) ||
          !isPathWithin(root, target) ||
          !subpath ||
          [...input.target!.split(sep), ...subpath.split(sep)].some((part) =>
            /^(?:\.git|\.cleetus)[. ]*$/i.test(part),
          )
        )
          return toolFail(
            "Clone destination must be a subdirectory inside the project, outside Git and Cleetus metadata.",
          );
      }
      const result = await runGit(
        this.sandbox,
        ["-c", `core.hooksPath=${devNull}`, "-c", "protocol.ext.allow=never", ...argv],
        ctx,
        input.operation === "clone" ? { protectProjectMetadata: true } : undefined,
      );
      return (
        runFailure(`git ${input.operation}`, result) ?? {
          ok: true,
          output: capOutput(
            [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n") ||
              `Git ${input.operation} completed.`,
          ),
        }
      );
    } catch (error) {
      return sandboxFailure(error);
    }
  }
}
