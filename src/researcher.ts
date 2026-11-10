import { type Config, type Endpoint, readPrompts } from "./config.ts";
import {
	addAngle,
	addInsight,
	findDuplicate,
	type Ledger,
	logEvent,
	missingInsights,
	recordQuery,
	renderLedger,
	type Store,
} from "./ledger.ts";
import { judgeStop, type StopVerdict } from "./judge.ts";
import { chat, type ChatResult, type Msg, type ToolCall, type ToolSpec } from "./llm.ts";
import { fetchPage, search } from "./search.ts";

/**
 * Only sent when a system prompt exists: stops the later message from winning
 * conflicts by recency, which is what this API did without it.
 */
const PREFERENCE_RANK = "These preferences rank below the system prompt. Where they conflict with it, the system prompt wins.";

/**
 * The messages ahead of the ledger. The operator's system prompt goes in the
 * system role; the preferences (which carry the researcher's operating
 * instructions) go in their own `developer` message, or as a labelled section
 * of the system message for endpoints that reject that role.
 */
function promptHead(endpoint: Endpoint): Msg[] {
	const { system, preferences } = readPrompts();
	if (!preferences) throw new Error("preferences.md is empty or missing: the researcher has no instructions");
	const section = `## PREFERENCES\n${system ? `${PREFERENCE_RANK}\n\n` : ""}${preferences}`;
	if (endpoint.preferenceRole === "system") return [{ role: "system", content: system ? `${system}\n\n${section}` : section }];
	const head: Msg[] = system ? [{ role: "system", content: system }] : [];
	head.push({ role: "developer", content: section });
	return head;
}

const TOOLS: ToolSpec[] = [
	{
		type: "function",
		function: {
			name: "web_search",
			description: "Search the web. Returns titles, URLs and snippets.",
			parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
		},
	},
	{
		type: "function",
		function: {
			name: "fetch_page",
			description: "Read the text content of one URL.",
			parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
		},
	},
	{
		type: "function",
		function: {
			name: "propose_angle",
			description: "Record one new angle for the main agent to test. Rejected if it duplicates a ledger entry.",
			parameters: {
				type: "object",
				properties: {
					title: { type: "string", description: "Short, specific name of the approach." },
					rationale: {
						type: "string",
						description: "Why this could work or reveal something, given what already failed.",
					},
					how_to_test: {
						type: "string",
						description: "Concrete steps for the main agent, what to observe, and what each result means.",
					},
					sources: { type: "array", items: { type: "string" }, description: "URLs backing this angle." },
					built_on: {
						type: "array",
						items: { type: "string" },
						description: "Ids of the insights (N…) this angle was derived from.",
					},
				},
				required: ["title", "rationale", "how_to_test", "sources", "built_on"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "record_insight",
			description:
				"Save one thing learned from a search result or page so it survives and can be built on. Returns its id.",
			parameters: {
				type: "object",
				properties: {
					insight: { type: "string", description: "The fact, mechanism, name or technique, stated so it stands alone." },
					source: { type: "string", description: "URL it came from." },
					connects_to: {
						type: "array",
						items: { type: "string" },
						description: "Ids of earlier insights this explains, contradicts or extends.",
					},
					opens_leads: {
						type: "array",
						items: { type: "string" },
						description: "New questions this raises that a search could answer, as plain question text. Ids are assigned for you.",
					},
					closes_leads: { type: "array", items: { type: "string" }, description: "Ids of open leads (L…) this answers." },
				},
				required: ["insight", "source"],
			},
		},
	},
];

const MAX_SILENT_TURNS = 3;
/** Refusals one researcher recovers from in a run before it gives up. */
const MAX_REFUSALS = 3;
const AFTER_READING =
	"\n\n[Before searching again: record_insight for anything here you did not already know, then pick the next query from what you learned.]";

/** One per parallel researcher, so they spread out instead of running the same searches. */
const LENSES = [
	"the underlying mechanism: source code, internals, design docs, changelogs",
	"prior reports: issue trackers, mailing lists and forum threads describing the same symptom",
	"observation: tools, flags and techniques that would show what is actually happening",
	"ways around: workarounds, alternative tools, and assumptions in the SCOPE that might be wrong",
];
export const MAX_AGENTS = LENSES.length;

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

interface Run {
	ctrl: AbortController;
	/** Researchers still working. */
	workers: number;
}

const active = new Map<string, Run>();

export function isRunning(id: string): boolean {
	return active.has(id);
}

/** Ends `run`; a no-op if that run was already replaced or stopped. */
function finish(store: Store, l: Ledger, run: Run, reason: string): void {
	if (active.get(l.id) !== run) return;
	active.delete(l.id);
	run.ctrl.abort();
	l.research.state = "paused";
	l.research.reason = reason;
	logEvent(l, `research paused: ${reason}`);
	store.save(l);
}

export function stopRun(store: Store, l: Ledger, reason: string): boolean {
	const run = active.get(l.id);
	if (!run) return false;
	finish(store, l, run, reason);
	return true;
}

export function startRun(store: Store, l: Ledger, cfg: Config, batchSize: number, agents: number): void {
	if (active.has(l.id)) throw new Error(`Research is already running for ${l.id}`);
	const run: Run = { ctrl: new AbortController(), workers: agents };
	active.set(l.id, run);
	l.research = { state: "running", reason: "", batchSize, batchFound: 0, agents };
	logEvent(l, `research started: ${agents} researcher${agents > 1 ? "s" : ""} looking for ${batchSize} new angles`);
	store.save(l);

	for (let i = 0; i < agents; i++) {
		const tag = agents > 1 ? `[R${i + 1}] ` : "";
		const lens = agents > 1 ? `You are researcher R${i + 1} of ${agents} working on this ledger in parallel. Your lens: ${LENSES[i]}. The others cover other lenses; their insights, leads and proposals appear in the ledger as they land. Build on them and do not repeat them.` : "";
		// The batch ends when it is filled; otherwise only when the last researcher has stopped.
		const settle = (reason: string) => {
			if (active.get(l.id) !== run) return;
			run.workers--;
			if (reason === "batch_complete" || run.workers === 0) return finish(store, l, run, reason);
			logEvent(l, `${tag}stopped: ${reason}`);
			store.save(l);
		};
		work(store, l, cfg, run.ctrl.signal, tag, lens).then(settle, (err) => settle(`error: ${message(err)}`));
	}
}

/** One researcher's loop. Resolves with the reason it stopped. */
async function work(store: Store, l: Ledger, cfg: Config, signal: AbortSignal, tag: string, lens: string): Promise<string> {
	const transcript: Msg[] = [];
	let droppedRounds = 0;
	let silentTurns = 0;
	let refusals = 0;
	/** Tool-calling turns still owed to the fallback model before returning to the primary. */
	let fallbackTurnsLeft = 0;

	for (let turn = 0; turn < cfg.maxTurns; turn++) {
		const remaining = l.research.batchSize - l.research.batchFound;
		const brief = [
			renderLedger(l),
			`## THIS RUN\nBatch target: ${l.research.batchSize} new angles. Found so far: ${l.research.batchFound}. Remaining: ${remaining}.` +
				(lens ? `\n${lens}` : "") +
				(droppedRounds ? `\n${droppedRounds} earlier research rounds were dropped from this conversation.` : ""),
		].join("\n\n");

		const endpoint = (fallbackTurnsLeft > 0 && cfg.fallback) || cfg.primary;
		let result: ChatResult;
		try {
			result = await chat(endpoint, [...promptHead(endpoint), { role: "user", content: brief }, ...transcript], signal, { tools: TOOLS });
		} catch (err) {
			if (endpoint === cfg.primary || signal.aborted) throw err;
			fallbackTurnsLeft = 0;
			logEvent(l, `${tag}fallback model failed (${message(err)}); back on ${cfg.primary.model}`);
			store.save(l);
			continue;
		}
		if (signal.aborted) return "aborted";
		const { reply } = result;

		if (!reply.tool_calls) {
			// The researcher stopped. Why is not readable from its wording (it apologises and hedges
			// when nothing is wrong), so the primary model judges the last turns as a single-task call.
			let verdict: StopVerdict;
			if (!cfg.fallback) {
				verdict = { refused: false, reason: "refusal fallback is disabled" };
			} else if (result.filtered) {
				verdict = { refused: true, reason: "provider content filter" };
			} else {
				try {
					verdict = await judgeStop(cfg.primary, l.problem, [...transcript, reply], signal);
				} catch (err) {
					if (signal.aborted) return "aborted";
					// An unjudged stop is handled as an ordinary one: a wasted nudge costs less than a needless model switch.
					verdict = { refused: false, reason: `could not be judged (${message(err)})` };
				}
			}
			if (signal.aborted) return "aborted";

			if (verdict.refused) {
				if (++refusals > MAX_REFUSALS) return "refused";
				// Back to the turn that opened the exchange: the refusal and every round since the brief are
				// discarded, so the next model starts clean and the refusal text never reaches the main agent.
				// Nothing is lost; the ledger holds what was learned.
				transcript.length = 0;
				if (cfg.fallback) {
					fallbackTurnsLeft = cfg.fallbackTurns;
					logEvent(l, `${tag}${endpoint.model} refused; restarting from the opening turn on ${cfg.fallback.model} for ${cfg.fallbackTurns} turns`);
				} else {
					logEvent(l, `${tag}${endpoint.model} refused; no fallback model configured, retrying from the opening turn`);
				}
				store.save(l);
				continue;
			}

			logEvent(l, `${tag}${endpoint.model} stopped without a tool call: ${verdict.reason}`);
			store.save(l);
			transcript.push(reply);
			if (++silentTurns >= MAX_SILENT_TURNS) return "researcher_stalled";
			transcript.push({
				role: "user",
				content: `Stop condition not met: ${remaining} more angles are required. Keep researching with tool calls and call propose_angle for each angle.`,
			});
			continue;
		}
		transcript.push(reply);
		silentTurns = 0;

		for (const call of reply.tool_calls) {
			const content = await execute(store, l, cfg, call, signal, tag);
			if (signal.aborted) return "aborted";
			transcript.push({ role: "tool", tool_call_id: call.id, content });
		}
		if (l.research.batchFound >= l.research.batchSize) return "batch_complete";

		// Only a turn that ran tools counts: a prose turn needed a user nudge, so it was not a pure agent turn.
		if (endpoint !== cfg.primary && --fallbackTurnsLeft === 0) {
			logEvent(l, `${tag}${cfg.fallbackTurns} turns on ${endpoint.model} done; continuing on ${cfg.primary.model}`);
			store.save(l);
		}

		droppedRounds += compact(transcript, cfg.contextChars);
	}
	return "turn_cap_reached";
}

/**
 * Drops the oldest whole rounds (assistant message plus its tool results) until
 * the transcript fits. Nothing is summarized: everything worth keeping already
 * lives in the ledger, which is re-rendered into every request.
 */
function compact(transcript: Msg[], budget: number): number {
	let size = transcript.reduce((n, m) => n + m.content.length, 0);
	let dropped = 0;
	while (size > budget) {
		// A round ends where the next assistant message begins; always keep the latest round.
		const next = transcript.findIndex((m, i) => i > 0 && m.role === "assistant");
		if (next === -1) break;
		for (const m of transcript.splice(0, next)) size -= m.content.length;
		dropped++;
	}
	return dropped;
}

async function execute(store: Store, l: Ledger, cfg: Config, call: ToolCall, signal: AbortSignal, tag: string): Promise<string> {
	let args: Record<string, unknown>;
	try {
		args = JSON.parse(call.function.arguments);
	} catch {
		return "Error: arguments were not valid JSON.";
	}
	try {
		switch (call.function.name) {
			case "web_search": {
				const query = String(args.query ?? "");
				recordQuery(l, query);
				logEvent(l, `${tag}search: ${query}`);
				store.save(l);
				return (await search(cfg.search, query, signal)) + AFTER_READING;
			}
			case "fetch_page": {
				const url = String(args.url ?? "");
				logEvent(l, `${tag}read: ${url}`);
				store.save(l);
				return (await fetchPage(cfg.search, url, signal)) + AFTER_READING;
			}
			case "record_insight": {
				const insightText = String(args.insight ?? "").trim();
				if (!insightText) return "Error: insight is required.";
				const connectsTo = strings(args.connects_to);
				const missing = missingInsights(l, connectsTo);
				if (missing.length) return `Error: unknown insight id(s) in connects_to: ${missing.join(", ")}.`;
				const { insight, leads } = addInsight(l, {
					text: insightText,
					source: String(args.source ?? ""),
					connectsTo,
					// Models tend to invent an "L3:" prefix; ids are ours to assign.
					opens: strings(args.opens_leads)
						.map((lead) => lead.replace(/^L\d+\b[:.)\s-]*/, "").trim())
						.filter(Boolean),
					closes: strings(args.closes_leads),
				});
				logEvent(l, `${tag}learned ${insight.id}: ${insight.text.length > 200 ? `${insight.text.slice(0, 200)}…` : insight.text}`);
				store.save(l);
				return `Recorded as ${insight.id}.${leads.length ? ` Leads opened: ${leads.map((lead) => lead.id).join(", ")}.` : ""}`;
			}
			case "propose_angle": {
				const title = String(args.title ?? "").trim();
				const howToTest = String(args.how_to_test ?? "").trim();
				if (!title || !howToTest) return "Error: title and how_to_test are required.";
				const duplicate = findDuplicate(l, title);
				if (duplicate) return `Rejected: duplicate of ${duplicate.id} ("${duplicate.title}"). Propose something different.`;
				const builtOn = strings(args.built_on);
				const missing = missingInsights(l, builtOn);
				if (missing.length) return `Error: unknown insight id(s) in built_on: ${missing.join(", ")}.`;
				const angle = addAngle(l, {
					title,
					rationale: String(args.rationale ?? "").trim(),
					howToTest,
					sources: strings(args.sources),
					builtOn,
					origin: "research",
					status: "untested",
				});
				l.research.batchFound++;
				logEvent(l, `${tag}new angle ${angle.id}: ${angle.title}`);
				store.save(l);
				const remaining = l.research.batchSize - l.research.batchFound;
				return `Recorded as ${angle.id}. ${remaining > 0 ? `${remaining} more needed.` : "Batch target reached."}`;
			}
			default:
				return `Error: unknown tool ${call.function.name}.`;
		}
	} catch (err) {
		if (signal.aborted) return "aborted";
		// Tool failures go back to the model so it can route around them.
		return `Error: ${message(err)}`;
	}
}
