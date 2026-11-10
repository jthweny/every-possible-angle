import assert from "node:assert/strict";
import { test } from "node:test";
import { primaryModelRestriction } from "../src/model-policy.ts";

test("fallback mode distinguishes model families even through router prefixes", () => {
	for (const model of ["mimo-v2.6-pro", "zai-org/GLM-5.3", "qwen/qwen3.5-397b", "deepseek-v4", "moonshotai/kimi-k2.5", "MiniMax-M3"]) {
		assert.equal(primaryModelRestriction(model, true, false), undefined, model);
	}
	for (const model of ["anthropic/claude-opus-5", "openai/gpt-5.4", "google/gemini-3-pro", "o3", "openai/o4-mini", "unrecognised-research-70b"]) {
		assert.equal(typeof primaryModelRestriction(model, true, false), "string", model);
	}
	assert.equal(typeof primaryModelRestriction("gpt-5-deepseek-distill", true, false), "string", "closed-model identifier takes precedence over an allowed substring");
});

test("turning fallback off or acknowledging the override admits otherwise blocked models", () => {
	assert.equal(primaryModelRestriction("anthropic/claude-opus-5", false, false), undefined);
	assert.equal(primaryModelRestriction("google/gemini-3-pro", true, true), undefined);
});
