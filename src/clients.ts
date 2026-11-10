import {
	accessSync,
	chmodSync,
	closeSync,
	constants,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { z } from "zod";

export type ClientId = "omp" | "claude" | "cursor" | "codex";

export interface ClientInfo {
	id: ClientId;
	name: string;
	detected: boolean;
	configPath: string;
}

export interface McpLaunch {
	command: string;
	args: string[];
	env?: Record<string, string>;
}

const serverName = "every-possible-angle";
const objectSchema = z.record(z.string(), z.unknown());
const errorCodeSchema = z.object({ code: z.string() });
const launchSchema = z.object({
	command: z.string().min(1),
	args: z.array(z.string()),
	env: z.record(z.string(), z.string()).optional(),
});

function hasExecutable(command: string): boolean {
	const extensions = process.platform === "win32"
		? ["", ...(process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";")]
		: [""];
	for (const directory of (process.env.PATH ?? "").split(delimiter)) {
		if (!directory) continue;
		for (const extension of extensions) {
			const candidate = join(directory, command + extension);
			try {
				if (!statSync(candidate).isFile()) continue;
				accessSync(candidate, process.platform === "win32" ? constants.F_OK : constants.X_OK);
				return true;
			} catch {
				// Missing or inaccessible PATH entries do not identify an installed client.
			}
		}
	}
	return false;
}

export function detectClients(home?: string): ClientInfo[] {
	const userHome = resolve(home ?? homedir());
	const useAgentOverride = home === undefined || userHome === resolve(homedir());
	const ompDirectory = useAgentOverride && process.env.PI_CODING_AGENT_DIR
		? resolve(process.env.PI_CODING_AGENT_DIR)
		: join(userHome, ".omp", "agent");
	const candidates: Array<ClientInfo & { paths: string[]; executables: string[] }> = [
		{
			id: "omp", name: "Oh My Pi", detected: false,
			configPath: join(ompDirectory, "mcp.json"),
			paths: [join(userHome, ".omp"), ompDirectory], executables: ["omp"],
		},
		{
			id: "claude", name: "Claude Code", detected: false,
			configPath: join(userHome, ".claude.json"),
			paths: [join(userHome, ".claude")], executables: ["claude"],
		},
		{
			id: "cursor", name: "Cursor", detected: false,
			configPath: join(userHome, ".cursor", "mcp.json"),
			paths: [join(userHome, ".cursor"), join(userHome, "Applications", "Cursor.app"),
				...(process.platform === "darwin" ? ["/Applications/Cursor.app"] : [])],
			executables: ["cursor", "cursor-agent"],
		},
		{
			id: "codex", name: "Codex", detected: false,
			configPath: join(userHome, ".codex", "config.toml"),
			paths: [join(userHome, ".codex")], executables: ["codex"],
		},
	];
	return candidates.map(({ paths, executables, ...client }) => ({
		...client,
		detected: existsSync(client.configPath) || paths.some(path => existsSync(path))
			|| executables.some(hasExecutable),
	}));
}

function errorCode(error: unknown): string {
	const result = errorCodeSchema.safeParse(error);
	return result.success ? ` (${result.data.code})` : "";
}

function readConfig(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		const result = errorCodeSchema.safeParse(error);
		if (result.success && result.data.code === "ENOENT") return undefined;
		throw new Error(`Cannot read client configuration at ${path}${errorCode(error)}.`);
	}
}

function parseConfig(text: string, path: string, toml: boolean): Record<string, unknown> {
	let parsed: unknown;
	try {
		parsed = toml ? parseToml(text, { integersAsBigInt: "asNeeded" }) : JSON.parse(text);
	} catch {
		// Parser errors can include excerpts containing credentials.
		throw new Error(`Invalid ${toml ? "TOML" : "JSON"} in ${path}; the file was not changed.`);
	}
	const result = objectSchema.safeParse(parsed);
	if (!result.success) {
		throw new Error(`Client configuration at ${path} must be an object; the file was not changed.`);
	}
	return result.data;
}

function writeAtomic(path: string, content: string): void {
	const directory = dirname(path);
	const temporary = join(directory, `.every-possible-angle-${randomUUID()}.tmp`);
	let descriptor: number | undefined;
	let created = false;
	try {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		descriptor = openSync(temporary, "wx", 0o600);
		created = true;
		writeFileSync(descriptor, content, "utf8");
		fsyncSync(descriptor);
		closeSync(descriptor);
		descriptor = undefined;
		renameSync(temporary, path);
		created = false;
	} catch (error) {
		throw new Error(`Cannot write client configuration at ${path}${errorCode(error)}.`);
	} finally {
		if (descriptor !== undefined) {
			try { closeSync(descriptor); } catch { /* Preserve the original failure. */ }
		}
		if (created) {
			try { unlinkSync(temporary); } catch { /* Preserve the original failure. */ }
		}
	}
}

/** Replaces this server's entry only; callers obtain the user's selection first. */
export function registerClient(client: ClientInfo, launch: McpLaunch): void {
	const validatedLaunch = launchSchema.safeParse(launch);
	if (!validatedLaunch.success) throw new Error("Invalid MCP launch command, arguments, or environment.");
	const toml = client.id === "codex";
	const text = readConfig(client.configPath);
	const config = text === undefined ? {} : parseConfig(text, client.configPath, toml);
	const key = toml ? "mcp_servers" : "mcpServers";
	const existingServers = Object.hasOwn(config, key) ? config[key] : {};
	const parsedServers = objectSchema.safeParse(existingServers);
	if (!parsedServers.success) {
		throw new Error(`Invalid ${key} map in ${client.configPath}; the file was not changed.`);
	}
	const servers = parsedServers.data;
	const entry: Record<string, unknown> = { ...validatedLaunch.data };
	if (client.id === "omp") {
		entry.type = "stdio";
		entry.timeout = 330_000;
	} else if (toml) {
		entry.tool_timeout_sec = 330;
	} else {
		entry.type = "stdio";
	}
	const existingEntry = objectSchema.safeParse(servers[serverName]);
	if (existingEntry.success && Object.hasOwn(existingEntry.data, "env")) {
		const existingEnv = objectSchema.safeParse(existingEntry.data.env);
		if (existingEnv.success) existingEntry.data.env = existingEnv.data;
	}
	if (existingEntry.success && isDeepStrictEqual(existingEntry.data, entry)) {
		try {
			chmodSync(client.configPath, 0o600);
		} catch (error) {
			throw new Error(`Cannot secure client configuration at ${client.configPath}${errorCode(error)}.`);
		}
		return;
	}
	servers[serverName] = entry;
	config[key] = servers;
	let serialized: string;
	try {
		serialized = toml ? stringifyToml(config) : `${JSON.stringify(config, null, 2)}\n`;
	} catch {
		throw new Error(`Cannot serialize client configuration at ${client.configPath}; the file was not changed.`);
	}
	writeAtomic(client.configPath, serialized);
}
