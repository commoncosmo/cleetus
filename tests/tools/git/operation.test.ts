import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoneSandbox } from "../../../src/sandbox/none";
import { GitOperationTool } from "../../../src/tools/git/operation";
import { scriptedSandbox } from "../../git/helpers";

test("runs checkout, merge, and merged-branch deletion in a real Git repository", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cleetus-git-workflow-"));
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(
      ["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
      { cwd: dir },
    );
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  try {
    git("init", "--initial-branch=main");
    git("commit", "--allow-empty", "-m", "initial");
    git("switch", "-c", "topic");
    git("commit", "--allow-empty", "-m", "topic");
    const topic = git("rev-parse", "HEAD");
    const tool = new GitOperationTool(new NoneSandbox(dir));
    const ctx = { projectDir: dir, abortSignal: new AbortController().signal };

    expect(await tool.run({ operation: "checkout", target: "main" }, ctx)).toMatchObject({
      ok: true,
    });
    expect(git("branch", "--show-current")).toBe("main");
    expect(await tool.run({ operation: "merge", target: "topic" }, ctx)).toMatchObject({
      ok: true,
    });
    expect(git("rev-parse", "HEAD")).toBe(topic);
    expect(await tool.run({ operation: "delete_branch", target: "topic" }, ctx)).toMatchObject({
      ok: true,
    });
    expect(git("branch", "--list", "topic")).toBe("");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("restricts clone destinations and Git options before dispatch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cleetus-git-clone-"));
  try {
    const { sandbox, calls } = scriptedSandbox([]);
    const tool = new GitOperationTool(sandbox);
    const ctx = { projectDir: dir, abortSignal: new AbortController().signal };
    const clone = { operation: "clone", repository: "https://example.com/source.git" };
    for (const target of ["../outside", ".", ".git/subdir", ".cleetus/subdir"]) {
      expect(await tool.run({ ...clone, target }, ctx)).toMatchObject({ ok: false });
    }
    expect(
      await tool.run({ ...clone, repository: "ext::ignored", target: "clone" }, ctx),
    ).toMatchObject({ ok: false });
    expect(await tool.run({ operation: "merge", target: "--abort" }, ctx)).toMatchObject({
      ok: false,
    });
    expect(calls).toHaveLength(0);
    expect(await tool.run({ ...clone, target: "clone space" }, ctx)).toMatchObject({ ok: true });
    expect(calls[0]!.command).toContain(
      "clone --no-recurse-submodules -- https://example.com/source.git",
    );
    expect(calls[0]!.opts.protectProjectMetadata).toBe(true);
    expect(await tool.run({ operation: "pull" }, ctx)).toMatchObject({ ok: true });
    expect(calls[1]!.command).toContain("pull --ff-only --no-rebase --no-recurse-submodules");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
