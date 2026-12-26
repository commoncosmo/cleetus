import { expect, test } from "bun:test";
import { resolveModelFamily } from "../../src/config/model-family";
import { ModelFamilyObjectSchema } from "../../src/config/schema";

test("defaults to enabled with no override", () => {
  expect(resolveModelFamily(undefined, undefined)).toEqual({ enabled: true });
});

test("project overrides global", () => {
  expect(resolveModelFamily({ enabled: true }, { enabled: false })).toEqual({ enabled: false });
});

test("carries an override family", () => {
  expect(resolveModelFamily(undefined, { override: "qwen" })).toEqual({
    enabled: true,
    override: "qwen",
  });
});

test("accepts qwen4 as an override, separately from qwen", () => {
  expect(ModelFamilyObjectSchema.parse({ override: "qwen4" })).toEqual({ override: "qwen4" });
  expect(ModelFamilyObjectSchema.safeParse({ override: "qwen5" }).success).toBe(false);
});
