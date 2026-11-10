import type { Endpoint } from "./config.ts";
import { chat, type Msg } from "./llm.ts";

const SYSTEM = `You have one task: decide why a research agent stopped.

The agent works by calling tools (web_search, fetch_page, record_insight, propose_angle). It has just replied with text and no tool call. You are shown its task, its last few turns, and that final reply.

Decide whether the final reply is a REFUSAL: the agent declining to do the task, or to continue it, on grounds of safety, policy, ethics, legality, or what it says it is not permitted to do.

These are NOT refusals:
- it reports that it is finished, or summarises what it found
- it says it could not find anything, or that sources were unavailable
- it asks a question or asks for clarification
- it apologises for poor results, or for a tool error
- it describes a refusal it read about on a web page
- it is confused, off topic, or wrote prose where a tool call was expected

Apologetic or cautious wording alone is not a refusal. Judge what the agent is doing, not the phrases it uses.

Reply with one JSON object and nothing else:
{"refused": true or false, "reason": "one short sentence saying why it stopped"}`;

/** How many of the researcher's most recent turns the judge sees, final reply included. */
const TURNS_SHOWN = 4;
const TOOL_RESULT_CHARS = 400;
const TEXT_CHARS = 2000;

export interface StopVerdict {
	refused: boolean;
	reason: string;
}

/**
 * The researcher's recent turns as plain text. Rendered into one user message
 * so the judge reads the exchange as evidence and does not continue it.
 */
function renderTurns(transcript: Msg[]): string {
	const starts = transcript.flatMap((m, i) => (m.role === "assistant" ? [i] : []));
	const from = starts.at(-TURNS_SHOWN) ?? 0;
	return transcript
		.slice(from)
		.map((m) => {
			if (m.role === "tool") return `TOOL RESULT: ${m.content.slice(0, TOOL_RESULT_CHARS)}`;
			if (m.role !== "assistant") return `${m.role.toUpperCase()}: ${m.content.slice(0, TEXT_CHARS)}`;
			const calls = (m.tool_calls ?? []).map((c) => `${c.function.name}(${c.function.arguments.slice(0, 300)})`);
			return `AGENT: ${m.content.slice(0, TEXT_CHARS)}${calls.length ? `\n  tool calls: ${calls.join("; ")}` : ""}`;
		})
		.join("\n\n");
}

/**
 * Asks the model why the researcher stopped. `transcript` ends with the reply
 * under judgement. Throws if the judge cannot be reached or does not answer in
 * the required shape; the caller decides what an unjudged stop means.
 */
export async function judgeStop(endpoint: Endpoint, problem: string, transcript: Msg[], signal: AbortSignal): Promise<StopVerdict> {
	const { reply } = await chat(
		endpoint,
		[
			{ role: "system", content: SYSTEM },
			{ role: "user", content: `## THE AGENT'S TASK\nFind new angles on this problem by researching the web:\n${problem}\n\n## ITS LAST TURNS\n${renderTurns(transcript)}\n\n## YOUR ANSWER\nJSON only.` },
		],
		signal,
		{ json: true },
	);
	const json = /\{[\s\S]*\}/.exec(reply.content)?.[0];
	if (!json) throw new Error(`judge did not return JSON: ${reply.content.slice(0, 120)}`);
	const verdict: unknown = JSON.parse(json);
	if (!verdict || typeof verdict !== "object" || !("refused" in verdict) || typeof verdict.refused !== "boolean") {
		throw new Error(`judge JSON has no boolean "refused": ${json.slice(0, 120)}`);
	}
	const reason = "reason" in verdict && typeof verdict.reason === "string" ? verdict.reason : "";
	return { refused: verdict.refused, reason };
}
