import { stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type { TodoItem } from "../tools/types";
import type { VerificationResult } from "./types";

export interface SeededTodoContract {
  expectedFiles: string[];
  verification: Array<"test" | "quality" | "build" | "launch" | "render">;
}

function cleanInline(value: string): string {
  return value
    .trim()
    .replace(/^`|`$/g, "")
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/[),.;:]+$/, "");
}

function looksLikeProjectPath(value: string): boolean {
  return (
    value.length > 0 &&
    !value.startsWith("/") &&
    !value.startsWith("../") &&
    !/^[a-z]:/i.test(value) &&
    !value.includes("://") &&
    !/[\s*{}[\]]/.test(value) &&
    (value.includes("/") || /^\.[\w.-]+$/.test(value) || /\.[a-z0-9]{1,8}$/i.test(value))
  );
}

/** Extract only an explicit Markdown file-summary table. This is intentionally narrower than
 * every code span in a plan: examples such as `.env`, output directories, and command arguments
 * are not necessarily promised deliverables. */
export function explicitPlanFiles(markdown: string): string[] {
  const lines = markdown.split(/\r?\n/);
  const files = new Set<string>();
  let inSummary = false;
  let sawTable = false;
  for (const line of lines) {
    if (/^#{1,6}\s+.*\b(?:file\s+summary|summary\s+of\s+files)\b/i.test(line)) {
      inSummary = true;
      sawTable = false;
      continue;
    }
    if (!inSummary) continue;
    if (/^#{1,6}\s+/.test(line)) break;
    if (!line.trim()) {
      if (sawTable) break;
      continue;
    }
    if (!line.trimStart().startsWith("|")) {
      if (sawTable) break;
      continue;
    }
    sawTable = true;
    const first = line.split("|")[1]?.trim() ?? "";
    if (/^(?:file|[-: ]+)$/i.test(first)) continue;
    const path = cleanInline(first.replaceAll("**", ""));
    if (looksLikeProjectPath(path)) files.add(path);
  }
  return [...files];
}

function finalVerificationSection(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  let start = lines.findIndex((line) =>
    /^#{1,6}\s+(?:Step\s+\d+\s*[—:.-]?\s*)?.*\b(?:full suite|final)\s+verification\b/i.test(line),
  );
  if (start < 0) {
    const numberedSteps = lines
      .map((line, index) => ({
        index,
        match: line.match(/^#{1,6}\s+(?:Step\s+)?\d+\s*[.)—:.-]?\s*(.*)$/i),
      }))
      .filter((entry): entry is { index: number; match: RegExpMatchArray } => entry.match !== null);
    const finalStep = numberedSteps.at(-1);
    if (finalStep && /\bverification\b/i.test(finalStep.match[1] ?? "")) {
      start = finalStep.index;
    }
  }
  if (start < 0) return "";
  const level = lines[start]!.match(/^(#+)/)?.[1]?.length ?? 2;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index++) {
    const heading = lines[index]!.match(/^(#+)\s+/);
    if (heading && heading[1]!.length <= level) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

export function seededTodoContract(markdown: string): SeededTodoContract {
  const section = finalVerificationSection(markdown);
  const verification: SeededTodoContract["verification"] = [];
  if (
    /\b(?:bun\s+test|run_tests|vitest|jest|pytest|cargo\s+test|go\s+test|swift\s+test)\b/i.test(
      section,
    )
  ) {
    verification.push("test");
  }
  if (
    /\b(?:tsc\s+--noEmit|typecheck|lint|bun\s+run\s+build|bunx\s+(?:tsc|biome|eslint)|cargo\s+check|swift\s+build)\b/i.test(
      section,
    )
  ) {
    verification.push("quality");
  }
  if (/\b(?:smoke(?:\s+test|\s+run)?|launch|start(?:s|ed)?\s+cleanly)\b/i.test(section)) {
    verification.push("launch");
  }
  if (
    /\b(?:playwright|cypress|browser|render(?:ed|ing)?|visual|user interface|web ?page|frontend|screen|dialog|modal|layout)\b/i.test(
      markdown,
    )
  ) {
    verification.push("render");
  }
  return { expectedFiles: explicitPlanFiles(markdown), verification };
}

function todoPathAnchors(content: string): string[] {
  const anchors = new Set<string>();
  for (const match of content.matchAll(/`([^`]+)`/g)) {
    const path = cleanInline(match[1]!);
    if (looksLikeProjectPath(path)) anchors.add(path);
  }
  for (const match of content.matchAll(/\(([^()]+)\)/g)) {
    const path = cleanInline(match[1]!);
    if (looksLikeProjectPath(path)) anchors.add(path);
  }
  for (const match of content.matchAll(/(?<![\w./])\.[a-z][\w.-]*/gi)) {
    anchors.add(cleanInline(match[0]));
  }
  return [...anchors];
}

const TODO_SEMANTIC_STOP_WORDS = new Set([
  "add",
  "and",
  "build",
  "change",
  "commit",
  "component",
  "components",
  "configure",
  "create",
  "css",
  "custom",
  "file",
  "files",
  "first",
  "implement",
  "implementation",
  "module",
  "page",
  "project",
  "section",
  "sections",
  "setup",
  "shared",
  "step",
  "update",
  "wire",
  "with",
  "write",
]);

function wordTokens(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Distinctive names let ordinary model-authored todos participate in phase detection even when
 * they omit literal paths. Generic work words are deliberately excluded so a random source write
 * cannot advance a vague item such as "Build shared components". */
function todoSemanticAnchors(content: string): string[] {
  const anchors = new Set<string>();
  for (const token of wordTokens(content)) {
    if (token.length >= 4 && !TODO_SEMANTIC_STOP_WORDS.has(token)) anchors.add(token);
  }
  for (const match of content.matchAll(/\b[A-Z][A-Za-z0-9]*\b/g)) {
    for (const token of wordTokens(match[0])) {
      if (token.length >= 3 && !TODO_SEMANTIC_STOP_WORDS.has(token)) anchors.add(token);
    }
  }
  return [...anchors];
}

/** Match named files and symbols against the file actually changed. */
export function todoMatchesEditedPath(content: string, path: string): boolean {
  const normalizedPath = path.replaceAll("\\", "/");
  const namedPaths = todoPathAnchors(content);
  if (namedPaths.length > 0) {
    const sourcePath = normalizedPath.replace(/\.test(?=\.[^/.]+$)/, "");
    return namedPaths.some(
      (anchor) =>
        normalizedPath === anchor ||
        normalizedPath.endsWith(`/${anchor}`) ||
        sourcePath === anchor ||
        sourcePath.endsWith(`/${anchor}`),
    );
  }
  const file = basename(normalizedPath);
  const tokens = new Set(wordTokens(file.replace(/\.[^.]+$/, "")));
  return todoSemanticAnchors(content).some((anchor) => tokens.has(anchor));
}

function todoMatchesDependencySetup(content: string, tool: string, args: unknown): boolean {
  const command = (args as { command?: unknown } | null)?.command;
  if (tool !== "bash" || typeof command !== "string") return false;
  const packages = command.match(
    /^\s*(?:cd\s+[^;&|\n]+\s+&&\s*)?(?:bun|npm|pnpm|yarn)\s+(?:add|install|i)\s+([^;&|<>\n]+)/i,
  )?.[1];
  if (!packages) return false;
  const packageTokens = new Set(wordTokens(packages));
  const words = wordTokens(content);
  return todoSemanticAnchors(content).some(
    (anchor) =>
      packageTokens.has(anchor) ||
      words.some(
        (word, i) => word === anchor && words[i + 1] && packageTokens.has(anchor + words[i + 1]),
      ),
  );
}

/** Find the next todo when its named path or distinctive semantic anchor appears in successful
 * tool activity. A full verification command may also enter a later verification-labelled step.
 * This reports a phase boundary; it never claims that the preceding task is complete. */
export function observedTodoPhaseTransition(input: {
  todos: TodoItem[];
  tool: string;
  args: unknown;
  diffPath?: string;
  fullVerification?: boolean;
}): { from: number; to: number } | null {
  const from = input.todos.findIndex((todo) => todo.status === "in_progress");
  if (from < 0) return null;
  const diffPath = input.diffPath;
  const active = input.todos[from]!;
  if (diffPath && todoMatchesEditedPath(active.content, diffPath)) return null;
  for (let to = from + 1; to < input.todos.length; to++) {
    const todo = input.todos[to]!;
    if (todo.status === "completed") continue;
    // Activity is not evidence that the tracker skipped several pending phases. In particular,
    // a full test run is common inside an early TDD loop and must not jump straight from
    // scaffolding to the final verification step.
    const interveningComplete = input.todos
      .slice(from + 1, to)
      .every((intervening) => intervening.status === "completed");
    if (!interveningComplete) continue;
    if (
      (diffPath && todoMatchesEditedPath(todo.content, diffPath)) ||
      todoMatchesDependencySetup(todo.content, input.tool, input.args)
    ) {
      return { from, to };
    }
    if (
      input.fullVerification &&
      /\b(?:verification|verify|test suite|quality gate|build gate)\b/i.test(todo.content)
    ) {
      return { from, to };
    }
  }
  return null;
}

function normalizedTodo(content: string): string {
  return content
    .toLowerCase()
    .replace(/[`*_—–-]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function todoTransitionSatisfied(
  priorTodos: TodoItem[],
  targetIndex: number,
  updatedTodos: TodoItem[],
): boolean {
  const target = priorTodos[targetIndex];
  if (!target) return true;
  const priorActive = priorTodos.findIndex((todo) => todo.status === "in_progress");
  const updatedActive = updatedTodos.findIndex((todo) => todo.status === "in_progress");
  const priorCompleted = priorTodos.filter((todo) => todo.status === "completed").length;
  const updatedCompleted = updatedTodos.filter((todo) => todo.status === "completed").length;
  // The model may legitimately reconcile to a different forward step than the activity heuristic
  // inferred. Accept that monotonic correction instead of forcing the guessed target.
  if (
    priorActive >= 0 &&
    updatedActive > priorActive &&
    (updatedCompleted > priorCompleted || updatedTodos[priorActive]?.status !== "in_progress")
  ) {
    return true;
  }
  const normalized = normalizedTodo(target.content);
  const updated = updatedTodos.find((todo) => normalizedTodo(todo.content) === normalized);
  if (updated) return updated.status !== "pending";
  return updatedActive >= targetIndex || updatedCompleted >= targetIndex;
}

export function missingVerificationEvidence(
  requirements: SeededTodoContract["verification"],
  results: VerificationResult[],
): SeededTodoContract["verification"] {
  return requirements.filter((requirement) => {
    if (requirement === "test") {
      return !results.some(
        (result) => result.ok && result.evidence === "test" && result.scope === "full",
      );
    }
    if (requirement === "quality") {
      return !results.some((result) => result.ok && result.evidence === "quality");
    }
    if (requirement === "build") {
      return !results.some(
        (result) =>
          result.ok &&
          !result.baseline &&
          /^(?:run_tests:check:build$|bash:(?:bun|npm|pnpm|yarn) run build\b)/i.test(result.key),
      );
    }
    if (requirement === "render") {
      return !results.some((result) => result.ok && result.evidence === "render");
    }
    return !results.some(
      (result) => result.ok && (result.evidence === "launch" || result.evidence === "render"),
    );
  });
}

export async function missingExpectedFiles(
  expectedFiles: string[],
  projectDir: string,
): Promise<string[]> {
  const missing: string[] = [];
  for (const path of expectedFiles) {
    try {
      if (!(await stat(resolve(projectDir, path))).isFile()) missing.push(path);
    } catch {
      missing.push(path);
    }
  }
  return missing;
}
