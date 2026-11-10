import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

export const EndpointSchema = z.object({
	baseUrl: z.url().refine((text) => {
		const url = new URL(text);
		return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
	}, "Use an HTTP(S) API base URL without credentials, a query or fragment"),
	model: z.string().trim().min(1),
	apiKey: z.string(),
	preferenceRole: z.enum(["developer", "system"]),
});

export const SettingsSchema = z.object({
	version: z.literal(1),
	primary: EndpointSchema,
	fallback: EndpointSchema.optional(),
	refusalFallback: z.object({ enabled: z.boolean(), allowIncompatiblePrimary: z.boolean() }),
	search: z.object({ tavily: z.string().optional(), exa: z.string().optional(), firecrawl: z.string().optional() })
		.refine((keys) => Object.values(keys).some(Boolean), "Configure at least one search API key"),
}).superRefine((settings, ctx) => {
	if (settings.refusalFallback.enabled && !settings.fallback) {
		ctx.addIssue({ code: "custom", message: "Refusal fallback requires a fallback model", path: ["fallback"] });
	}
});

export type Settings = z.infer<typeof SettingsSchema>;

export function settingsPath(): string {
	return process.env.EPA_CONFIG_FILE ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "every-possible-angle", "config.json");
}

export function readSettings(): Settings | undefined {
	let contents: string;
	try {
		contents = readFileSync(settingsPath(), "utf8");
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return undefined;
		throw new Error(`Cannot read settings at ${settingsPath()}`);
	}
	try {
		return SettingsSchema.parse(JSON.parse(contents));
	} catch {
		// A validator's issue payload may include the offending secret: never print it.
		throw new Error(`Invalid settings at ${settingsPath()}. Run every-possible-angle setup to repair them.`);
	}
}

export function saveSettings(settings: Settings): void {
	const validated = SettingsSchema.parse(settings);
	const path = settingsPath();
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const tmp = `${path}.${randomUUID()}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(validated, null, 2)}\n`, { mode: 0o600 });
	renameSync(tmp, path);
}
