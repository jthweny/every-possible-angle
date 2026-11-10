#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { startServer } from "./index.ts";
import { setup } from "./setup.ts";

const manifest = z.object({ version: z.string(), private: z.boolean().optional() }).parse(
	JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")),
);
const args = process.argv.slice(2);
const command = args[0] ?? (process.stdin.isTTY ? "setup" : "serve");

try {
	if (command === "--version" || command === "-v") {
		console.log(manifest.version);
	} else if (command === "--help" || command === "-h" || command === "help") {
		console.log(`every-possible-angle ${manifest.version}\n\nCommands:\n  setup [--local]   Configure models, API keys and coding-agent registration\n  serve             Run the MCP server over stdio (no wizard or research at startup)\n\nNo command: setup in a terminal, serve when connected over stdio.\n--local registers this installed copy with Node instead of a registry npx command.\nPrivate test packages always use local registration. Nothing is published by this CLI.`);
	} else if (command === "setup") {
		if (args.slice(1).some((arg) => arg !== "--local")) throw new Error("Usage: every-possible-angle setup [--local]");
		if (!process.stdin.isTTY) throw new Error("Setup needs an interactive terminal. Run every-possible-angle setup in your terminal, not inside the MCP stdio transport.");
		await setup(args.includes("--local") || Boolean(manifest.private));
	} else if (command === "serve" && args.length <= 1) {
		await startServer();
	} else {
		throw new Error(`Unknown command. Run every-possible-angle --help.`);
	}
} catch (error) {
	if (error instanceof Error && error.name === "ExitPromptError") {
		console.error("Setup cancelled.");
		process.exitCode = 130;
	} else {
		console.error(error instanceof Error ? error.message : "every-possible-angle failed");
		process.exitCode = 1;
	}
}
