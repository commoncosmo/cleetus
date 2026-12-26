import { afterEach, describe, expect, test } from "bun:test";
import { applyEffort } from "../../../src/agent/effort";
import { detectFamily } from "../../../src/providers/families";
import { buildMessagesQwen4 } from "../../../src/providers/families/shape";
import { LlamaCppProvider } from "../../../src/providers/llama-cpp";
import { chatOpenAI } from "../../../src/providers/openai-compat";
import { StrataProvider } from "../../../src/providers/strata";
import type { ChatOptions, Message, Provider } from "../../../src/providers/types";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const DONE = 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';

/** Answers every request and returns the parsed chat bodies the server would have received. */
function captureBodies(label = ""): Record<string, unknown>[] {
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/models")) {
      return Response.json({ data: [{ id: "iq3_s", meta: { label } }] });
    }
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(DONE, { headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  return bodies;
}

async function drain(events: ReturnType<Provider["chat"]>): Promise<void> {
  for await (const _ of events) {
    // consume
  }
}

const hi: Message[] = [{ role: "user", content: "hi" }];
const send = (req: ChatOptions) => drain(chatOpenAI({ baseUrl: "http://x" }, req));

describe("qwen4 detection", () => {
  test.each([
    "Qwen/Qwen4-35B-A3B",
    "Qwen/Qwen4-35B-A3B-FP8",
    "qwen4",
    "qwen4:35b",
    "qwen4-35b-a3b",
    "lmstudio-community/Qwen4-35B-A3B-MLX-4bit",
    "hf.co/unsloth/Qwen4-35B-A3B-GGUF:Q4_K_M",
    "Huihui-Qwen4-35B-A3B-abliterated-Q4_K_M.gguf",
    "Qwen 4 35B IQ3_S",
  ])("%s is qwen4", (id) => {
    expect(detectFamily(id)?.name).toBe("qwen4");
  });

  test.each([
    "qwen3.6:35b",
    "Qwen3-4B",
    "Qwen3-Coder-30B-A3B-Instruct-GGUF",
    "qwen2.5-coder-7b-instruct-q4_k_m.gguf",
    "Qwen1.5-4B-Chat",
    "qwen:4b",
    "qwen-4b",
    "Qwen3.8-27B",
    "Qwen3.8-Flash-Next IQ3_S",
  ])("%s stays on the older qwen profile", (id) => {
    expect(detectFamily(id)?.name).toBe("qwen");
  });

  test("an explicit override still wins in both directions", () => {
    expect(detectFamily("my-renamed-model", "qwen4")?.name).toBe("qwen4");
    expect(detectFamily("Qwen4-35B-A3B", "qwen")?.name).toBe("qwen");
  });
});

describe("qwen4 effort", () => {
  test.each([
    ["low", "low"],
    ["medium", "high"],
    ["high", "high"],
    ["xhigh", "xhigh"],
  ] as const)("%s is sent as %s", (level, wire) => {
    expect(applyEffort({ model: "qwen4:35b", messages: hi }, level).reasoningEffort).toBe(wire);
  });

  test("older qwen models keep medium and the xhigh clamp", () => {
    const at = (level: "medium" | "xhigh") =>
      applyEffort({ model: "qwen3.6:35b", messages: hi }, level).reasoningEffort;
    expect(at("medium")).toBe("medium");
    expect(at("xhigh")).toBe("high");
  });

  test("a model that rejected thinking still gets no effort", () => {
    const req = applyEffort({ model: "qwen4:35b", messages: hi }, "high", new Set(["qwen4:35b"]));
    expect(req.reasoningEffort).toBeUndefined();
  });
});

describe("qwen4 request body", () => {
  test("uses the model card's thinking-mode sampling, with an explicit zero penalty", async () => {
    const bodies = captureBodies();
    await send({ model: "Qwen/Qwen4-35B-A3B", messages: hi });
    expect(bodies[0]).toMatchObject({
      temperature: 1.0,
      top_p: 0.95,
      top_k: 20,
      presence_penalty: 0,
    });
  });

  test("caller-supplied sampling still wins", async () => {
    const bodies = captureBodies();
    await send({ model: "qwen4:35b", messages: hi, temperature: 0.2, presencePenalty: 0.5 });
    expect(bodies[0]).toMatchObject({ temperature: 0.2, top_p: 0.95, presence_penalty: 0.5 });
  });

  test("older qwen requests are unchanged", async () => {
    const bodies = captureBodies();
    await send({
      model: "qwen3.6:35b",
      messages: [...hi, { role: "assistant", content: "a", reasoning: "thought" }],
      reasoningEffort: "medium",
    });
    expect(bodies[0]).toMatchObject({
      temperature: 0.7,
      top_p: 0.8,
      top_k: 20,
      presence_penalty: 1.0,
      reasoning_effort: "medium",
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "a" },
      ],
    });
    expect(JSON.stringify(bodies[0])).not.toContain("thought");
  });

  test("llama.cpp constrained output drops the effort and uses non-thinking sampling", async () => {
    const bodies = captureBodies();
    const provider = new LlamaCppProvider({ baseUrl: "http://x" });
    const responseFormat = { name: "r", schema: { type: "object" }, kind: "json" as const };
    await drain(
      provider.chat({
        model: "Qwen4-35B-A3B-Q4_K_M.gguf",
        messages: hi,
        reasoningEffort: "high",
        responseFormat,
      }),
    );
    expect(bodies[0]).toMatchObject({
      chat_template_kwargs: { enable_thinking: false },
      temperature: 0.7,
      top_p: 0.8,
      presence_penalty: 1.5,
    });
    expect(bodies[0]).not.toHaveProperty("reasoning_effort");

    // Older families keep sending the effort next to the switch.
    await drain(
      provider.chat({
        model: "qwen3.6",
        messages: hi,
        reasoningEffort: "high",
        responseFormat,
      }),
    );
    expect(bodies[1]).toMatchObject({ reasoning_effort: "high", presence_penalty: 1.0 });
  });

  test("a Strata alias labelled Qwen4 gets the same treatment", async () => {
    const bodies = captureBodies("Qwen4-35B-A3B IQ3_S");
    const provider = new StrataProvider({ baseUrl: "http://x" });
    // The alias hides the family from applyEffort, so the default level arrives unmapped.
    await drain(provider.chat(applyEffort({ model: "iq3_s", messages: hi }, "medium")));
    expect(bodies[0]).toMatchObject({
      model: "iq3_s",
      temperature: 1.0,
      presence_penalty: 0,
      reasoning_effort: "high",
    });
  });
});

test("qwen4 replays thinking under both field names, on answers and tool calls", () => {
  const messages: Message[] = [
    { role: "user", content: "q" },
    {
      role: "assistant",
      content: "",
      reasoning: "look first",
      toolCalls: [{ id: "c1", name: "read_file", args: { path: "a" } }],
    },
    { role: "tool", content: "body", toolCallId: "c1" },
    { role: "assistant", content: "done", reasoning: "now answer" },
  ];
  expect(buildMessagesQwen4(messages)).toEqual([
    { role: "user", content: "q" },
    {
      role: "assistant",
      content: null,
      reasoning: "look first",
      reasoning_content: "look first",
      tool_calls: [
        { id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } },
      ],
    },
    { role: "tool", tool_call_id: "c1", content: "body" },
    {
      role: "assistant",
      content: "done",
      reasoning: "now answer",
      reasoning_content: "now answer",
    },
  ]);
});
