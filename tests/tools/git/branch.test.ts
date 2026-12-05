import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoneSandbox } from "../../../src/sandbox/none";
import { GitBranchTool } from "../../../src/tools/git/branch";

test("creates and checks out a new branch without discarding index or worktree changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cleetus-branch-"));
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: dir });
    expect(result.stderr.toString().trim()).not.toContain("fatal:");
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  };
  try {
    git("init", "--initial-branch=main");
    const file = join(dir, "index.html");
    await writeFile(file, "original\n");
    git("add", "index.html");
    git(
      "-c",
      "user.name=Cleetus Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-m",
      "base",
    );
    await writeFile(file, "staged\n");
    git("add", "index.html");
    await writeFile(file, "unstaged\n");
    const status = git("status", "--porcelain");
    const before = git("rev-parse", "HEAD");
    const tool = new GitBranchTool(new NoneSandbox(dir));
    const ctx = { projectDir: dir, abortSignal: new AbortController().signal };

    const result = await tool.run({ name: "feature/redesign" }, ctx);
    expect(result).toMatchObject({
      ok: true,
      output: "Switched to new branch 'feature/redesign'.",
    });
    expect(git("branch", "--show-current")).toBe("feature/redesign");
    expect(git("rev-parse", "HEAD")).toBe(before);
    expect(git("status", "--porcelain")).toBe(status);
    expect(await Bun.file(file).text()).toBe("unstaged\n");

    const duplicate = await tool.run({ name: "main" }, ctx);
    expect(duplicate.ok).toBe(false);
    expect(git("branch", "--show-current")).toBe("feature/redesign");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
