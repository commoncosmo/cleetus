import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { staticRouter } from "../../src/agent/router";
import { AgentRuntime, type AgentRuntimeOptions } from "../../src/agent/runtime";
import { EventLog } from "../../src/events/log";
import { ProviderRegistry } from "../../src/providers/registry";
import type { ChatOptions, Provider, StreamEvent } from "../../src/providers/types";
import { ToolDispatcher } from "../../src/tools/dispatcher";
import { ToolRegistry } from "../../src/tools/registry";

/** Thinks, then answers, on every call. */
class ThinkingProvider implements Provider {
  requests: ChatOptions[] = [];
  constructor(private readonly thinking: string) {}
  async listModels() {
    return [{ id: "m" }];
  }
  async *chat(opts: ChatOptions): AsyncIterable<StreamEvent> {
    this.requests.push(opts);
    yield { type: "reasoning-delta", text: this.thinking };
    yield { type: "text-delta", text: `answer ${this.requests.length}` };
    yield { type: "finish", reason: "stop" };
  }
  async embed() {
    return [0];
  }
}

let dir: string;
let log: EventLog;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cleetus-thinking-"));
  log = new EventLog(join(dir, "events.db"));
});
afterEach(async () => {
  log.close();
  await rm(dir, { recursive: true, force: true });
});

function runtimeFor(
  model: string,
  provider: Provider,
  overrides: Partial<AgentRuntimeOptions> = {},
) {
  const providers = new ProviderRegistry();
  providers.register("lm", provider);
  const tools = new ToolRegistry();
  return new AgentRuntime({
    providers,
    tools,
    dispatcher: new ToolDispatcher(tools),
    log,
    router: staticRouter({ provider: "lm", model }),
    systemPrompt: () => "sys",
    projectDir: dir,
    resolvePermission: async () => "allow",
    maxToolLoops: 5,
    ...overrides,
  });
}

const answers = (req: ChatOptions) => req.messages.filter((m) => m.role === "assistant");

test("qwen4 carries the thinking behind a final answer into the next turn", async () => {
  const provider = new ThinkingProvider("because");
  const runtime = runtimeFor("qwen4:35b", provider);
  await runtime.runTurn("s", "hello");
  await runtime.runTurn("s", "and again");
  expect(answers(provider.requests[1]!)).toEqual([
    { role: "assistant", content: "answer 1", reasoning: "because" },
  ]);
});

test.each(["qwen3.6:35b", "gpt-oss-20b"])("%s final answers stay without it", async (model) => {
  const provider = new ThinkingProvider("because");
  const runtime = runtimeFor(model, provider);
  await runtime.runTurn("s", "hello");
  await runtime.runTurn("s", "and again");
  expect(answers(provider.requests[1]!)).toEqual([{ role: "assistant", content: "answer 1" }]);
});

test("model_family.enabled: false turns it off", async () => {
  const provider = new ThinkingProvider("because");
  const runtime = runtimeFor("qwen4:35b", provider, { modelFamily: { enabled: false } });
  await runtime.runTurn("s", "hello");
  await runtime.runTurn("s", "and again");
  expect(answers(provider.requests[1]!)[0]).not.toHaveProperty("reasoning");
});

test("replayed thinking counts toward the context budget, so old turns still get trimmed", async () => {
  // ~2,000 estimated tokens of thinking per turn against an 8K window. Numbered so the
  // stream watchdog doesn't mistake it for a loop.
  const thinking = Array.from({ length: 450 }, (_, i) => `weigh option ${i}.`).join(" ");
  const run = async (model: string) => {
    const provider = new ThinkingProvider(thinking);
    const runtime = runtimeFor(model, provider, { modelContextLength: () => 8192 });
    for (let i = 0; i < 6; i++) await runtime.runTurn(model, `question ${i}`);
    return answers(provider.requests.at(-1)!).length;
  };
  expect(await run("qwen4:35b")).toBeLessThan(5);
  // The older profile never sends thinking, so nothing needs to go.
  expect(await run("qwen3.6:35b")).toBe(5);
});
