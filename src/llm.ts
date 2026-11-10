import { setTimeout as delay } from "node:timers/promises";
import type { Endpoint } from "./config.ts";

export interface ToolCall {
	id: string;
	type: "function";
	function: { name: string; arguments: string };
}

export interface AssistantMsg {
	role: "assistant";
	content: string;
	tool_calls?: ToolCall[];
}

export type Msg =
	| { role: "system" | "developer" | "user"; content: string }
	| AssistantMsg
	| { role: "tool"; tool_call_id: string; content: string };

export interface ToolSpec {
	type: "function";
	function: { name: string; description: string; parameters: object };
}

const RETRY_DELAYS_MS = [1_000, 4_000, 12_000, 30_000];
const REQUEST_TIMEOUT_MS = 180_000;

/**
 * Requests in flight across every researcher in this process. Parallel
 * researchers share one provider account, and the provider rejects bursts
 * ("Too many concurrent requests") well below what a few loops can produce.
 */
const MAX_IN_FLIGHT = Number(process.env.EPA_LLM_CONCURRENCY ?? 3);
let inFlight = 0;
const waiting: (() => void)[] = [];

async function acquire(): Promise<void> {
	if (inFlight < MAX_IN_FLIGHT) {
		inFlight++;
		return;
	}
	const { promise, resolve } = Promise.withResolvers<void>();
	waiting.push(resolve);
	await promise;
}

function release(): void {
	// Hand the slot straight to the next waiter, so the count never dips and lets a third party jump the queue.
	const next = waiting.shift();
	if (next) next();
	else inFlight--;
}

export interface ChatResult {
	reply: AssistantMsg;
	/** The provider itself blocked the completion (`finish_reason: content_filter`). */
	filtered: boolean;
}

export interface ChatOptions {
	tools?: ToolSpec[];
	/** Ask the provider to constrain the reply to a JSON object. */
	json?: boolean;
}

/** One OpenAI-compatible chat completion. Retries 429/5xx/network; never retries an abort. */
export async function chat(endpoint: Endpoint, messages: Msg[], signal: AbortSignal, options: ChatOptions = {}): Promise<ChatResult> {
	const request = {
		model: endpoint.model,
		messages,
		...(options.tools ? { tools: options.tools, tool_choice: "auto" } : {}),
		...(options.json ? { response_format: { type: "json_object" } } : {}),
	};
	await acquire();
	try {
		let lastError = "";
		for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
			if (attempt > 0) await delay(RETRY_DELAYS_MS[attempt - 1]!, undefined, { signal });
			signal.throwIfAborted();
			let res: Response;
			try {
				res = await fetch(`${endpoint.baseUrl}/chat/completions`, {
					method: "POST",
					headers: { authorization: `Bearer ${endpoint.apiKey}`, "content-type": "application/json" },
					body: JSON.stringify(request),
					signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
				});
			} catch (err) {
				signal.throwIfAborted();
				lastError = String(err);
				continue;
			}
			if (res.status === 429 || res.status >= 500) {
				lastError = `HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`;
				continue;
			}
			if (!res.ok) throw new Error(`${endpoint.model} request failed, HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);

			const body = (await res.json()) as {
				choices?: { finish_reason?: string; message?: { content?: string | null; tool_calls?: ToolCall[] } }[];
			};
			const choice = body.choices?.[0];
			if (!choice?.message) {
				lastError = `response had no message: ${JSON.stringify(body).slice(0, 300)}`;
				continue;
			}
			// Rebuilt rather than passed through: provider-specific fields (reasoning) must not be echoed back.
			return {
				reply: {
					role: "assistant",
					content: choice.message.content ?? "",
					...(choice.message.tool_calls?.length ? { tool_calls: choice.message.tool_calls } : {}),
				},
				filtered: choice.finish_reason === "content_filter",
			};
		}
		throw new Error(`${endpoint.model} request failed after retries: ${lastError}`);
	} finally {
		release();
	}
}
