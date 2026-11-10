import { z } from "zod";

export interface Provider {
	id: string;
	name: string;
	baseUrl: string;
	fallback: boolean;
}

// omp presets: https://github.com/can1357/oh-my-pi/blob/main/packages/catalog/src/provider-models/openai-compat.ts
export const PROVIDERS: Provider[] = [
	{ id: "openrouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", fallback: false },
	{ id: "fireworks", name: "Fireworks", baseUrl: "https://api.fireworks.ai/inference/v1", fallback: false },
	{ id: "deepinfra", name: "DeepInfra", baseUrl: "https://api.deepinfra.com/v1/openai", fallback: false },
	{ id: "together", name: "Together AI", baseUrl: "https://api.together.xyz/v1", fallback: false },
	{ id: "groq", name: "Groq", baseUrl: "https://api.groq.com/openai/v1", fallback: false },
	// https://api.vultrinference.com/docs/get-started/quickstart
	{ id: "vultr", name: "Vultr", baseUrl: "https://api.vultrinference.com/v1", fallback: false },
	// https://docs.abliteration.ai/api/introduction
	{ id: "abliteration", name: "Abliteration.ai", baseUrl: "https://api.abliteration.ai/v1", fallback: true },
	// https://silkcompute.com/docs and https://silkcompute.com/docs/models (no /v1 prefix).
	{ id: "silkcompute", name: "Silk Compute", baseUrl: "https://api.silkcompute.com", fallback: true },
	// https://platform.audn.ai/docs/openapi.yaml
	{ id: "audn", name: "Audn", baseUrl: "https://platform.audn.ai/api/v1", fallback: true },
	// https://www.arliai.com/docs/api
	{ id: "arliai", name: "Arli AI", baseUrl: "https://api.arliai.com/v1", fallback: true },
	{ id: "nanogpt", name: "NanoGPT", baseUrl: "https://nano-gpt.com/api/v1", fallback: true },
	{ id: "venice", name: "Venice AI", baseUrl: "https://api.venice.ai/api/v1", fallback: true },
	// https://docs.anonrouter.ai/api-reference (OpenAI compatibility mode).
	{ id: "anonrouter", name: "AnonRouter", baseUrl: "https://api.anonrouter.ai/v1", fallback: true },
];

export interface DiscoveredModel {
	id: string;
	name?: string;
}

const modelsResponseSchema = z.object({
	data: z.array(z.object({
		id: z.string().trim().min(1),
		name: z.string().optional(),
	})).min(1),
});

export async function discoverModels(baseUrl: string, apiKey: string): Promise<DiscoveredModel[]> {
	let url: URL;
	try {
		url = new URL(baseUrl.trim());
	} catch {
		throw new Error("Model discovery requires a valid HTTP or HTTPS base URL.");
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error("Model discovery only supports HTTP or HTTPS base URLs.");
	}
	if (url.username || url.password) {
		throw new Error("Remove embedded credentials from the base URL and use the API key field instead.");
	}
	url.pathname = `${url.pathname.replace(/\/+$/, "")}/models`;
	url.hash = "";

	const signal = AbortSignal.timeout(30_000);
	let response: Response;
	try {
		response = await fetch(url, {
			method: "GET",
			headers: apiKey ? { Accept: "application/json", Authorization: `Bearer ${apiKey}` } : { Accept: "application/json" },
			signal,
			redirect: "error",
		});
	} catch {
		if (signal.aborted) throw new Error("Model discovery timed out after 30 seconds.");
		throw new Error("Could not fetch models. Check the base URL, network connection, and API key.");
	}
	if (!response.ok) {
		await response.body?.cancel().catch(() => undefined);
		if (response.status === 401 || response.status === 403) {
			throw new Error(`Model discovery was denied (HTTP ${response.status}). Check the API key and its model-listing permissions.`);
		}
		throw new Error(`Model discovery failed (HTTP ${response.status}). Check that this provider supports GET /models at the configured base URL.`);
	}

	let payload: unknown;
	try {
		payload = await response.json();
	} catch {
		if (signal.aborted) throw new Error("Model discovery timed out after 30 seconds.");
		throw new Error("The model endpoint did not return valid JSON. Check the provider's OpenAI-compatible base URL.");
	}
	const parsed = modelsResponseSchema.safeParse(payload);
	if (!parsed.success) {
		throw new Error("The model endpoint must return a nonempty OpenAI-compatible data array with a nonempty string id and optional string name for each model.");
	}

	const unique = new Map<string, DiscoveredModel>();
	for (const model of parsed.data.data) {
		const existing = unique.get(model.id);
		if (!existing || (!existing.name && model.name)) unique.set(model.id, model);
	}
	return Array.from(unique.values()).sort((a, b) => a.id.localeCompare(b.id));
}
