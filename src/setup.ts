import { z } from "zod";
import { checkbox, confirm, input, password, search, select } from "@inquirer/prompts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { detectClients, registerClient, type McpLaunch } from "./clients.ts";
import { discoverModels, PROVIDERS, type DiscoveredModel } from "./providers.ts";
import { EndpointSchema, readSettings, saveSettings, settingsPath, type Settings } from "./settings.ts";
import { FALLBACK_ACKNOWLEDGEMENT, MODEL_MATCH_GUIDANCE, primaryModelRestriction } from "./model-policy.ts";
import type { Endpoint } from "./config.ts";
import { SEARCH_PROVIDERS, type SearchKeys } from "./search.ts";

const PACKAGE_ROOT = fileURLToPath(new URL("../", import.meta.url));

/** Keep explanatory text separate from controls and readable in a narrow terminal. */
function explain(text: string): void {
	const width = Math.max(20, Math.min(84, (process.stdout.columns ?? 88) - 4));
	for (const paragraph of text.split("\n")) {
		let remaining = paragraph.trim();
		if (!remaining) {
			console.log();
			continue;
		}
		while (remaining.length > width) {
			const space = remaining.lastIndexOf(" ", width);
			const end = space > 0 ? space : width;
			console.log(`  ${remaining.slice(0, end)}`);
			remaining = remaining.slice(end).trimStart();
		}
		console.log(`  ${remaining}`);
	}
}

async function apiKey(label: string, saved?: string): Promise<string> {
	if (saved && await confirm({ message: `Reuse the saved ${label} API key?`, default: true })) return saved;
	return password({ message: `${label} API key:`, mask: "*" });
}

async function chooseEndpoint(kind: "primary" | "fallback", enabled: boolean, override: boolean, previous?: Endpoint): Promise<Endpoint> {
	while (true) {
		console.log(`\n${kind === "primary" ? "Primary research model" : "Uncensored fallback model"}\n`);
		if (kind === "fallback") explain(MODEL_MATCH_GUIDANCE);
		const presets = PROVIDERS.filter((p) => kind === "primary" || p.fallback);
		const provider = await select({
			message: kind === "primary" ? "Primary research provider:" : "Uncensored fallback provider:",
			choices: [...presets.map((p) => ({ name: p.name, value: p.id })), { name: "Other OpenAI-compatible endpoint", value: "custom" }],
			default: previous ? presets.find((p) => p.baseUrl === previous.baseUrl)?.id ?? "custom" : undefined,
		});
		const preset = presets.find((p) => p.id === provider);
		const baseUrl = preset?.baseUrl ?? (await input({
			message: "API base URL (include /v1 if needed):",
			default: previous?.baseUrl,
			validate: (value) => EndpointSchema.shape.baseUrl.safeParse(value).success || "Enter a full HTTP(S) URL without credentials, query or fragment.",
		})).replace(/\/+$/, "");
		const key = await apiKey(preset?.name ?? "endpoint", previous?.baseUrl === baseUrl ? previous.apiKey : undefined);
		let models: DiscoveredModel[] = [];
		explain("Fetching available models...");
		try {
			models = await discoverModels(baseUrl, key);
		} catch (error) {
			explain(error instanceof Error ? error.message : "Model discovery failed.");
			explain("Check the URL/key, retry, or enter the exact model ID from your provider.");
			const action = await select({ message: "Next step:", choices: [
				{ name: "Choose provider / enter key again", value: "retry" },
				{ name: "Enter a model ID manually", value: "manual" },
			] });
			if (action === "retry") continue;
		}
		const allowed = models.filter((model) => kind !== "primary" || !primaryModelRestriction(model.id, enabled, override));
		if (models.length !== allowed.length) explain(`${models.length - allowed.length} model(s) hidden by the fallback compatibility filter.`);
		const model = allowed.length ? await search({
			message: `${kind === "primary" ? "Research" : "Fallback"} model (type to search):`,
			source: async (term) => allowed.filter((m) => `${m.id} ${m.name ?? ""}`.toLowerCase().includes((term ?? "").toLowerCase()))
				.map((m) => ({ name: m.name ? `${m.name} (${m.id})` : m.id, value: m.id })),
		}) : await input({
			message: "Exact model ID:",
			default: previous?.model,
			validate: (value) => {
				if (!value.trim()) return "A model is required.";
				return kind === "primary" ? primaryModelRestriction(value, enabled, override) ?? true : true;
			},
		});
		if (kind === "fallback") {
			explain("Confirm you checked that this model is uncensored and supports tool calls.");
			if (!await confirm({ message: "Use this fallback model?", default: false })) continue;
		}
		return { baseUrl, model: model.trim(), apiKey: key, preferenceRole: /mimo/i.test(model) ? "developer" : "system" };
	}
}

export async function setup(local: boolean): Promise<void> {
	console.log("\nevery-possible-angle\nSetup\n");
	explain("Connect your research models, search services and coding agents.\nAPI keys are hidden while you type. Leave a key blank only for a local endpoint that needs none. Ctrl+C cancels; settings are saved after model/key selection.");
	console.log("\n1 / 3  Models\n");
	explain("What is refusal fallback?\n\nIf the researcher stops, the primary model checks whether it finished normally or refused the task. If it refused, research restarts from the opening turn using a second, uncensored model. This switch is temporary: after just four tool-calling turns, it automatically returns to your main research model (normally non-uncensored). Keeping the uncensored model's role brief limits its usage and cost; actual savings depend on model prices. Findings already saved in the shared ledger are kept.\n\nEnabled: you configure both models. Extra checks and fallback calls can add cost. Both model providers receive the research context. Choose a fallback with similar size, reasoning ability and writing style; compatibility is not guaranteed.\n\nBy default, this mode restricts the primary to recognised Chinese model families. Other families include Western closed models: Anthropic Claude, OpenAI GPT/o-series and Google Gemini. Their providers may apply additional safety checks or classifiers that interrupt the automatic model-switching flow. You can explicitly override the restriction. Chinese-model providers can filter requests too; origin alone does not guarantee compatibility.\n\nDisabled: research uses only the primary model, without refusal checks or model switching. Any model family can be selected.");
	let previous: Settings | undefined;
	try {
		previous = readSettings();
	} catch (error) {
		explain(error instanceof Error ? error.message : "Existing config is unreadable.");
		if (!await confirm({ message: "Replace the invalid settings after setup succeeds?", default: false })) return;
	}
	console.log();
	const enabled = await confirm({ message: "Enable refusal fallback?", default: previous?.refusalFallback.enabled ?? false });
	let override = false;
	if (enabled) {
		explain("The compatibility filter allows MiMo, GLM, Qwen, DeepSeek, Kimi and similar families. To select other families, acknowledge the override below.");
		override = (await checkbox({
			message: "Compatibility override (optional):",
			choices: [{ name: FALLBACK_ACKNOWLEDGEMENT, value: "allow", checked: previous?.refusalFallback.allowIncompatiblePrimary ?? false }],
		})).includes("allow");
	} else {
		explain("Fallback disabled. Choose any research model that supports tool calls.");
	}
	const primary = await chooseEndpoint("primary", enabled, override, previous?.primary);
	const fallback = enabled ? await chooseEndpoint("fallback", enabled, override, previous?.fallback) : undefined;
	console.log("\n2 / 3  Search\n");
	explain("Choose at least one service. Each search queries every selected provider.");
	const selectedSearch = await checkbox({
		message: "Search providers:",
		choices: SEARCH_PROVIDERS.map((name) => ({ name, value: name, checked: Boolean(previous?.search[name]) })),
		validate: (values) => values.length > 0 || "Choose at least one search provider.",
	});
	const keys: SearchKeys = {};
	for (const name of selectedSearch) {
		while (!keys[name]) keys[name] = (await apiKey(name, previous?.search[name])).trim();
	}
	saveSettings({ version: 1, primary, fallback, refusalFallback: { enabled, allowIncompatiblePrimary: override }, search: keys });
	const personal = dirname(settingsPath());
	mkdirSync(personal, { recursive: true, mode: 0o700 });
	for (const file of ["preferences.md", "system.md"]) {
		const target = join(personal, file);
		if (!existsSync(target)) writeFileSync(target, file === "system.md" ? "" : readFileSync(join(PACKAGE_ROOT, file), "utf8"), { mode: 0o600, flag: "wx" });
	}
	console.log("\n3 / 3  Coding agents\n");
	explain("Detected clients are preselected. Space toggles a client; Enter confirms.\nOnly selected client configurations will be changed.");

	const clients = detectClients();
	const selected = await checkbox({
		message: "Register with:",
		choices: clients.map((client) => ({ name: `${client.name}${client.detected ? " (detected)" : ""}`, value: client.id, checked: client.detected })),
	});
	const manifest = z.object({ version: z.string() }).parse(JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")));
	const launch: McpLaunch = {
		command: local ? process.execPath : process.platform === "win32" ? "npx.cmd" : "npx",
		args: local ? [resolve(PACKAGE_ROOT, "dist", "cli.js"), "serve"] : ["-y", `every-possible-angle@${manifest.version}`, "serve"],
		env: { EPA_CONFIG_FILE: resolve(settingsPath()) },
	};
	for (const client of clients.filter((c) => selected.includes(c.id))) {
		try {
			registerClient(client, launch);
			console.log(`  Registered ${client.name}`);
		} catch (error) {
			console.error(`${client.name}: ${error instanceof Error ? error.message : "registration failed"}. Saved research settings are intact; repair the client file and run setup again.`);
			process.exitCode = 1;
		}
	}
	console.log("\nSetup saved\n");
	explain(`Primary: ${primary.model}\nFallback: ${fallback ? `${fallback.model} (four tool-calling turns)` : "disabled"}\nSearch: ${selectedSearch.join(", ")}`);
	console.log(`\n  Settings: ${settingsPath()}\n  System prompt: ${join(personal, "system.md")}\n  Research instructions: ${join(personal, "preferences.md")}\n`);
	if (selected.length) {
		explain("Restart your selected coding agents to load the MCP.");
	} else {
		explain("No coding agents were registered. For another MCP client, use this launch configuration:");
		console.log(JSON.stringify(launch, null, 2));
	}
	explain("Research starts only when your coding agent opens an investigation.");
}
