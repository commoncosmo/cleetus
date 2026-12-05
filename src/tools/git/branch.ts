import { devNull } from "node:os";
import { shellJoin } from "../../git/quote";
import { runGit } from "../../git/run";
import type { Sandbox } from "../../sandbox/types";
import type { Tool, ToolContext, ToolResult } from "../types";
import { runFailure, sandboxFailure, toolFail } from "./shared";

export class GitBranchTool implements Tool {
  name = "git_branch";
  mutates = true;
  description =
    "Create and switch to a new local branch from the current commit, keeping uncommitted changes. " +
    "Use this before editing when the user asks for changes on a new branch.";
  parameters = {
    type: "object",
    properties: { name: { type: "string", description: "Name of the new local branch." } },
    required: ["name"],
    additionalProperties: false,
  };

  constructor(private readonly sandbox: Sandbox) {}

  serialize(args: unknown): string {
    return shellJoin(["git", "switch", "-c", (args as { name: string }).name]);
  }

  async run(args: unknown, ctx: ToolContext): Promise<ToolResult> {
    const { name } = args as { name?: string };
    if (!name || name.startsWith("-") || name === "HEAD") {
      return toolFail("Provide a valid new local branch name.");
    }
    try {
      const valid = await runGit(this.sandbox, ["check-ref-format", `refs/heads/${name}`], ctx);
      if (valid.exitCode === 1) return toolFail("Provide a valid new local branch name.");
      const invalid = runFailure("git check-ref-format", valid);
      if (invalid) return invalid;
      // The narrowly authorized operation should not run a repository's post-checkout hook.
      const result = await runGit(
        this.sandbox,
        [
          "-c",
          `core.hooksPath=${devNull}`,
          "switch",
          "--no-track",
          "--no-recurse-submodules",
          `--create=${name}`,
        ],
        ctx,
      );
      return (
        runFailure("git switch", result) ?? {
          ok: true,
          output: `Switched to new branch '${name}'.`,
        }
      );
    } catch (error) {
      return sandboxFailure(error);
    }
  }
}
