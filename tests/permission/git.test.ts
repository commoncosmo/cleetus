import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluatePermission } from "../../src/permission/evaluator";
import { gitGrantRule, gitPermissionRequest } from "../../src/permission/git";
import { persistRule } from "../../src/permission/persist";
import type { PermissionRules } from "../../src/permission/types";
import { loadPermissions } from "../helpers/trusted-config";

function decision(rules: PermissionRules, tool: string, args: object, summary = tool) {
  return evaluatePermission(
    rules,
    tool,
    summary,
    undefined,
    undefined,
    undefined,
    gitPermissionRequest(tool, args),
  );
}

test("Git group grants distinguish local, remote, and destructive work", () => {
  const rules: PermissionRules = {
    project: [{ gitScope: "normal", decision: "allow" }],
    global: [],
  };
  expect(decision(rules, "git_branch", { name: "feature" })).toBe("allow");
  expect(decision(rules, "git_commit", { message: "new work", stage: "all" })).toBe("allow");
  expect(decision(rules, "git", { operation: "merge", target: "feature" })).toBe("allow");
  expect(
    decision(rules, "git", {
      operation: "clone",
      target: "repo",
      repository: "https://example.com/git",
    }),
  ).toBe("ask");
  expect(decision(rules, "git_push", {})).toBe("ask");
  expect(decision(rules, "git", { operation: "delete_branch", target: "old" })).toBe("ask");

  rules.project.push({ gitScope: "remote", decision: "allow" });
  expect(decision(rules, "git", { operation: "pull" })).toBe("allow");
  expect(decision(rules, "git_push", {})).toBe("allow");
  expect(decision(rules, "git_push", { force: true })).toBe("ask");
  rules.project.push({ gitScope: "destructive", decision: "allow" });
  expect(decision(rules, "git_push", { force: true })).toBe("allow");
  expect(decision(rules, "git", { operation: "delete_branch", target: "old" })).toBe("allow");
});

test("all Git approvals leave shell, GitHub, and unknown operations outside the grant", () => {
  const rules: PermissionRules = { project: [{ gitScope: "all", decision: "allow" }], global: [] };
  expect(decision(rules, "git_push", { force: true })).toBe("allow");
  expect(decision(rules, "bash", { command: "git push && other-command" })).toBe("ask");
  expect(decision(rules, "create_pr", { title: "fix" })).toBe("ask");
  expect(decision(rules, "git_custom", {})).toBe("ask");
  expect(decision(rules, "git", { operation: "constructor" })).toBe("ask");
});

test("saved exact approvals bind every argument and exact denials beat broad approvals", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cleetus-git-grant-"));
  try {
    const path = join(dir, "permissions.yaml");
    const args = { message: "line one\nline two", stage: ["a.ts"] };
    const request = gitPermissionRequest("git_commit", args)!;
    await persistRule(path, { ...gitGrantRule(request, "exact"), decision: "allow" });
    const load = () => loadPermissions({ projectDir: dir, globalPath: path });
    const loaded = await load();
    expect(decision(loaded, "git_commit", { stage: ["a.ts"], message: args.message })).toBe(
      "allow",
    );
    expect(decision(loaded, "git_commit", { ...args, stage: "all" })).toBe("ask");
    expect(decision(loaded, "git_commit", { ...args, message: "line one\ndifferent" })).toBe("ask");
    expect(await Bun.file(path).text()).not.toContain("line one");
    await persistRule(path, { gitScope: "all", decision: "allow" });
    await persistRule(path, { ...gitGrantRule(request, "exact"), decision: "deny" });
    const withDenial = await load();
    expect(decision(withDenial, "git_commit", args)).toBe("deny");
    expect(decision(withDenial, "git_commit", { ...args, stage: "all" })).toBe("allow");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejects YAML that mixes a Git group with shell authority", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cleetus-invalid-git-grant-"));
  try {
    const path = join(dir, "permissions.yaml");
    await Bun.write(path, "rules:\n  - tool: bash\n    git_scope: all\n    decision: allow\n");
    await expect(loadPermissions({ projectDir: dir, globalPath: path })).rejects.toThrow(
      "git rules require git_scope",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
