import assert from "node:assert/strict";
import { test } from "node:test";
import { EndpointSchema, SettingsSchema } from "../src/settings.ts";

const primary = { baseUrl: "http://127.0.0.1:1234/v1", model: "custom-chat", apiKey: "", preferenceRole: "system" };

test("optional fallback has a complete endpoint only when enabled", () => {
	const settings = { version: 1, primary, refusalFallback: { enabled: false, allowIncompatiblePrimary: false }, search: { exa: "test-search-key" } };
	assert.equal(SettingsSchema.safeParse(settings).success, true);
	assert.equal(SettingsSchema.safeParse({ ...settings, refusalFallback: { ...settings.refusalFallback, enabled: true } }).success, false);
	assert.equal(SettingsSchema.safeParse({ ...settings, search: {} }).success, false);
});

test("endpoint rejects credentials and non-HTTP URLs but permits keyless local inference", () => {
	assert.equal(EndpointSchema.safeParse(primary).success, true);
	for (const baseUrl of ["file:///tmp/models", "https://user:secret@host/v1", "https://host/v1?api_key=secret", "https://host/v1#frag"]) {
		assert.equal(EndpointSchema.safeParse({ ...primary, baseUrl }).success, false);
	}
});
