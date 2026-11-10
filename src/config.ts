import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { parse } from "yaml";
import { z } from "zod";
import { SEARCH_PROVIDERS, type SearchKeys } from "./search.ts";
import { EndpointSchema, readSettings, settingsPath } from "./settings.ts";
import { primaryModelRestriction } from "./model-policy.ts";

export type Endpoint = z.infer<typeof EndpointSchema>;

export interface Config {
	primary: Endpoint;
	fallback?: Endpoint;
	fallbackTurns: number;
	search: SearchKeys;
	contextChars: number;
	maxTurns: number;
}

const OmpModels = z.object({ providers: z.record(z.string(), z.object({ apiKey: z.string().optional(), baseUrl: z.string().optional() })).optional() });
const PACKAGE_ROOT = fileURLToPath(new URL("../", import.meta.url));

function readOmpFile(name: string): string | undefined {
	const dir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".omp", "agent");
	try {
		return readFileSync(join(dir, name), "utf8");
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return undefined;
		throw new Error(`Cannot read omp ${name}`);
	}
}

export function stateDir(): string {
	return resolve(process.env.EPA_STATE_DIR ?? ".angles");
}

function readPrompt(envVar: string, file: string): string {
	const personal = join(dirname(settingsPath()), file);
	const path = process.env[envVar] ?? (existsSync(personal) ? personal : join(PACKAGE_ROOT, file));
	try {
		return readFileSync(path, "utf8").trim();
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return "";
		throw new Error(`Cannot read ${file}`);
	}
}

/** Re-read both prompts every turn, including after a model handoff. */
export function readPrompts(): { system: string; preferences: string } {
	return { system: readPrompt("EPA_SYSTEM_FILE", "system.md"), preferences: readPrompt("EPA_PREFERENCES_FILE", "preferences.md") };
}

/** Explicit environment > saved setup > legacy omp files. Credentials stay outside the package. */
export function loadConfig(): Config {
	const saved = readSettings();
	const dotenv = readOmpFile(".env");
	const ompEnv = dotenv ? parseEnv(dotenv) : {};
	const setting = (name: string): string | undefined => process.env[name] || ompEnv[name];
	const models = readOmpFile("models.yml");
	const providers = models ? OmpModels.parse(parse(models)).providers ?? {} : {};

	const endpoint = (prefix: string, stored: Endpoint | undefined, providerName: string, model: string, role: Endpoint["preferenceRole"]): Endpoint | undefined => {
		const provider = providers[setting(`${prefix}_OMP_PROVIDER`) ?? providerName];
		const ompKey = provider?.apiKey ? setting(provider.apiKey) ?? provider.apiKey : undefined;
		const apiKey = process.env[`${prefix}_API_KEY`] ?? stored?.apiKey ?? ompEnv[`${prefix}_API_KEY`] ?? ompKey;
		const baseUrl = process.env[`${prefix}_BASE_URL`] ?? stored?.baseUrl ?? ompEnv[`${prefix}_BASE_URL`] ?? provider?.baseUrl;
		if (apiKey === undefined || !baseUrl) return undefined;
		const result = EndpointSchema.safeParse({
			baseUrl: baseUrl.replace(/\/+$/, ""),
			model: process.env[`${prefix}_MODEL`] ?? stored?.model ?? ompEnv[`${prefix}_MODEL`] ?? model,
			apiKey,
			preferenceRole: process.env[`${prefix}_PREFERENCE_ROLE`] ?? stored?.preferenceRole ?? ompEnv[`${prefix}_PREFERENCE_ROLE`] ?? role,
		});
		if (!result.success) throw new Error(`Invalid ${prefix} endpoint configuration`);
		return result.data;
	};

	const primary = endpoint("EPA_LLM", saved?.primary, "vultr", "mimo-v2.6-pro", "developer");
	if (!primary) throw new Error("No research model configured. Run npx every-possible-angle setup.");
	const candidate = endpoint("EPA_FALLBACK", saved?.fallback, "silkcompute", "glm-5.3-flash-uncensored", "system");
	const enabled = process.env.EPA_REFUSAL_FALLBACK !== undefined
		? z.enum(["0", "1"]).parse(process.env.EPA_REFUSAL_FALLBACK) === "1"
		: saved?.refusalFallback.enabled ?? Boolean(candidate);
	if (enabled && !candidate) throw new Error("Refusal fallback is enabled but has no model. Run every-possible-angle setup.");
	const override = process.env.EPA_ALLOW_INCOMPATIBLE_PRIMARY !== undefined
		? z.enum(["0", "1"]).parse(process.env.EPA_ALLOW_INCOMPATIBLE_PRIMARY) === "1"
		: saved?.refusalFallback.allowIncompatiblePrimary ?? false;
	const restriction = primaryModelRestriction(primary.model, enabled, override);
	if (restriction) throw new Error(`${restriction} Run setup to choose another model or explicitly acknowledge the compatibility override.`);

	const search: SearchKeys = {};
	for (const name of SEARCH_PROVIDERS) {
		const variable = `${name.toUpperCase()}_API_KEY`;
		const key = process.env[variable] || saved?.search[name] || ompEnv[variable];
		if (key) search[name] = key;
	}
	if (Object.keys(search).length === 0) throw new Error("No search API key configured. Run npx every-possible-angle setup.");
	const positive = z.coerce.number().int().positive();
	return {
		primary,
		fallback: enabled ? candidate : undefined,
		fallbackTurns: positive.parse(setting("EPA_FALLBACK_TURNS") ?? 4),
		search,
		contextChars: positive.parse(setting("EPA_CONTEXT_CHARS") ?? 120_000),
		maxTurns: positive.parse(setting("EPA_MAX_TURNS") ?? 40),
	};
}
