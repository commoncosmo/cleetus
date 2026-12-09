import { createHash } from "node:crypto";
import type { GitOperation } from "../git/operations";
import type { PermissionRule } from "./types";

export const GIT_PERMISSION_GROUPS = ["normal", "remote", "destructive"] as const;
export type GitPermissionGroup = (typeof GIT_PERMISSION_GROUPS)[number];
export const GIT_PERMISSION_SCOPES = ["exact", ...GIT_PERMISSION_GROUPS, "all"] as const;
export type GitPermissionScope = (typeof GIT_PERMISSION_SCOPES)[number];

export const GIT_PERMISSION_LABELS: Record<GitPermissionScope, string> = {
  exact: "This exact Git command",
  normal: "Routine local Git operations",
  remote: "Remote Git operations",
  destructive: "Destructive Git operations",
  all: "All Git operations (git *)",
};

export const GIT_PERMISSION_DETAILS: Record<GitPermissionGroup | "all", string> = {
  normal: "Init, status, diff, log, add, commit,\ncreate or switch branches, and merge.",
  remote: "Clone, fetch, fast-forward pull, and push.",
  destructive: "Includes branch deletion and force push.",
  all: "Includes normal, remote, and destructive operations.",
};

const groupsByOperation: Record<GitOperation, GitPermissionGroup> = {
  clone: "remote",
  fetch: "remote",
  pull: "remote",
  checkout: "normal",
  merge: "normal",
  delete_branch: "destructive",
};

const groupsByTool = new Map<string, GitPermissionGroup>([
  ["git_init", "normal"],
  ["git_status", "normal"],
  ["git_diff", "normal"],
  ["git_log", "normal"],
  ["git_branch", "normal"],
  ["git_add", "normal"],
  ["git_commit", "normal"],
]);

export interface GitPermissionRequest {
  tool: string;
  group: GitPermissionGroup;
  commandHash: string;
}

export function gitPermissionRequest(
  tool: string,
  args: unknown,
): GitPermissionRequest | undefined {
  const input = args as { operation?: string; force?: boolean } | null;
  const group =
    tool === "git"
      ? typeof input?.operation === "string" && Object.hasOwn(groupsByOperation, input.operation)
        ? groupsByOperation[input.operation as GitOperation]
        : undefined
      : tool === "git_push"
        ? input?.force
          ? "destructive"
          : "remote"
        : groupsByTool.get(tool);
  if (!group) return undefined;
  // Tool arguments are JSON. Normalize key order and bind the whole call, including fields
  // omitted from short display summaries. Saved rules need not contain commit messages or URLs.
  const command = JSON.stringify([tool, args ?? {}], (_key, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
  });
  return { tool, group, commandHash: createHash("sha256").update(command).digest("hex") };
}

export function gitGrantRule(
  request: GitPermissionRequest,
  scope: GitPermissionScope,
): Omit<PermissionRule, "decision"> {
  return scope === "exact"
    ? { gitScope: scope, gitCommandHash: request.commandHash }
    : { gitScope: scope };
}

export function gitRuleMatches(rule: PermissionRule, request?: GitPermissionRequest): boolean {
  if (!request || !rule.gitScope) return false;
  return rule.gitScope === "exact"
    ? rule.gitCommandHash === request.commandHash
    : rule.gitScope === "all" || rule.gitScope === request.group;
}
