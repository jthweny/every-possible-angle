import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadConfig, stateDir } from "./config.ts";
import { addAngle, applyOutcome, type Ledger, logEvent, OUTCOMES, renderAngle, renderLedger, Store } from "./ledger.ts";
import { isRunning, MAX_AGENTS, startRun, stopRun } from "./researcher.ts";

const INSTRUCTIONS = `Use this server when you are stuck: you have tried everything you can think of and are about to give up or repeat yourself. A background research agent searches the web for new angles while you keep a shared ledger of what has been tried.

Loop:
1. start_investigation — describe the problem, the scope, and EVERYTHING already tried. Research starts immediately.
2. check_research — blocks until new angles arrive or research pauses. It pauses by itself after each batch; call stop_research if you already have enough.
3. Test the angles yourself. Do not wait for the batch: research keeps running in the background while you test, so start on the first angle as soon as check_research returns it.
4. report_results — record each outcome and add what the tests revealed to the findings/scope, so the next batch builds on it.
5. Not solved? resume_research (optionally with guidance) and go to 2.

The ledger is on disk. If your context was compacted, call get_ledger to recover the full state.`;

const DEFAULT_BATCH = 5;

const store = new Store(stateDir());
const server = new McpServer({ name: "every-possible-angle", version: "0.1.0" }, { instructions: INSTRUCTIONS });

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });

function status(l: Ledger): string {
	const r = l.research;
	const untested = l.angles.filter((a) => a.status === "untested").length;
	const state = isRunning(l.id)
		? `running, ${r.agents} researcher${r.agents > 1 ? "s" : ""} (${r.batchFound}/${r.batchSize} of this batch found)`
		: `paused (${r.reason})`;
	return `investigation: ${l.id}\nresearch: ${state}\nangles: ${l.angles.length - untested} tested, ${untested} awaiting test`;
}

const id = z.string().describe("Investigation id returned by start_investigation.");
const batchSize = z.number().int().min(1).max(20).describe("New angles to find before research pauses itself.");
const agents = z
	.number()
	.int()
	.min(1)
	.max(MAX_AGENTS)
	.default(1)
	.describe("Researchers to run in parallel on this ledger. Each takes a different lens (mechanism, prior reports, observation, ways around) and they share everything they learn. Use more for hard problems.");

server.registerTool(
	"start_investigation",
	{
		description:
			"Open an investigation for a problem you are stuck on and start the background web-research agent. List every approach already tried so it is never suggested again. Returns the investigation id.",
		inputSchema: {
			problem: z.string().min(1).describe("What you are trying to achieve and how it fails. Include exact error text."),
			scope: z
				.string()
				.describe("Everything the researcher needs: stack, versions, environment, constraints, what is known to be true."),
			already_tried: z
				.array(
					z.object({
						approach: z.string().min(1),
						outcome: z.enum(OUTCOMES).default("failed"),
						notes: z.string().optional().describe("What happened: output, error, why it did not help."),
					}),
				)
				.describe("Every approach attempted so far."),
			batch_size: batchSize.default(DEFAULT_BATCH),
			agents,
			guidance: z.string().optional().describe("Optional direction for the researcher, e.g. where to look first."),
		},
	},
	async (args) => {
		const cfg = loadConfig();
		const l = store.create(args.problem, args.scope);
		l.guidance = args.guidance ?? "";
		for (const t of args.already_tried) {
			addAngle(l, {
				title: t.approach,
				rationale: "",
				howToTest: "",
				sources: [],
				builtOn: [],
				origin: "main",
				status: "tested",
				outcome: t.outcome,
				notes: t.notes,
			});
		}
		startRun(store, l, cfg, args.batch_size, args.agents);
		return text(`${status(l)}\n\nResearch is running in the background. Call check_research with this id.`);
	},
);

server.registerTool(
	"check_research",
	{
		description:
			"Get research progress and angles to test. Blocks until at least one new angle is available or research pauses, up to wait_seconds. Returns activity since your last check plus every angle still awaiting a test. Research continues while you test what this returns; report_results can be called mid-run.",
		inputSchema: {
			id,
			wait_seconds: z.number().int().min(0).max(300).default(45).describe("Maximum time to block. 0 returns immediately."),
		},
	},
	async (args) => {
		const l = store.get(args.id);
		const deadline = Date.now() + args.wait_seconds * 1000;
		while (isRunning(l.id) && !l.angles.some((a) => !a.delivered) && Date.now() < deadline) {
			await store.waitForChange(l.id, deadline - Date.now());
		}

		const events = l.events.filter((e) => e.seq > l.deliveredSeq);
		const untested = l.angles.filter((a) => a.status === "untested");
		const fresh = new Set(untested.filter((a) => !a.delivered).map((a) => a.id));
		l.deliveredSeq = l.nextSeq - 1;
		for (const a of untested) a.delivered = true;
		store.save(l);

		const next = isRunning(l.id)
			? "Research is still running. Test what you have, call check_research again for more, or stop_research if this is enough."
			: untested.length
				? "Research is paused. Test these angles, then call report_results."
				: "Research is paused with nothing awaiting test. Call resume_research for another batch.";
		return text(
			[
				status(l),
				`## Activity since last check\n${events.map((e) => `- ${e.text}`).join("\n") || "(none)"}`,
				`## Angles awaiting test (${untested.length}, ${fresh.size} new)\n${
					untested.map((a) => (fresh.has(a.id) ? "[NEW] " : "") + renderAngle(a)).join("\n\n") || "(none)"
				}`,
				next,
			].join("\n\n"),
		);
	},
);

server.registerTool(
	"report_results",
	{
		description:
			"Record what happened when you tested angles, and update the shared scope with what the tests revealed. The researcher sees this on its next step, including mid-run. Also use also_tried for approaches you attempted on your own.",
		inputSchema: {
			id,
			results: z
				.array(
					z.object({
						angle_id: z.string().describe("Angle id such as A7."),
						outcome: z.enum(OUTCOMES),
						notes: z.string().describe("What you ran and what you observed, including exact errors."),
					}),
				)
				.default([]),
			findings: z
				.array(z.string())
				.default([])
				.describe("New facts the tests established (causes ruled in or out, behaviour observed). Appended to the ledger."),
			scope: z.string().optional().describe("Full replacement for the scope text, when the picture has changed."),
			also_tried: z
				.array(z.object({ approach: z.string().min(1), outcome: z.enum(OUTCOMES), notes: z.string().optional() }))
				.default([])
				.describe("Approaches you tried that did not come from the researcher."),
		},
	},
	async (args) => {
		const l = store.get(args.id);
		const unknown = args.results.filter((r) => !l.angles.some((a) => a.id === r.angle_id)).map((r) => r.angle_id);
		if (unknown.length) throw new Error(`Unknown angle id(s): ${unknown.join(", ")}. Nothing was recorded.`);

		for (const r of args.results) {
			const angle = l.angles.find((a) => a.id === r.angle_id)!;
			applyOutcome(l, angle, r.outcome, r.notes);
			logEvent(l, `main agent tested ${angle.id}: ${r.outcome}`);
		}
		for (const t of args.also_tried) {
			addAngle(l, {
				title: t.approach,
				rationale: "",
				howToTest: "",
				sources: [],
				builtOn: [],
				origin: "main",
				status: "tested",
				outcome: t.outcome,
				notes: t.notes,
			});
		}
		l.findings.push(...args.findings);
		if (args.scope !== undefined) l.scope = args.scope;
		if (args.findings.length || args.scope !== undefined) logEvent(l, "main agent updated scope/findings");
		store.save(l);

		const solved = args.results.some((r) => r.outcome === "worked");
		const next = solved
			? "An angle worked. Call stop_research if research is still running."
			: isRunning(l.id)
				? "Research is running and will use these results."
				: "Call resume_research for a new batch informed by these results.";
		return text(`${status(l)}\n\n${next}`);
	},
);

server.registerTool(
	"resume_research",
	{
		description:
			"Start the next research batch on a paused investigation. If research is already running, updates its guidance and batch target in place (the number of researchers cannot change mid-run).",
		inputSchema: {
			id,
			batch_size: batchSize.default(DEFAULT_BATCH),
			agents,
			guidance: z
				.string()
				.optional()
				.describe("Direction for this batch, e.g. 'stop looking at config, look at kernel-level causes'. Replaces earlier guidance."),
		},
	},
	async (args) => {
		const l = store.get(args.id);
		if (args.guidance !== undefined) l.guidance = args.guidance;
		if (isRunning(l.id)) {
			l.research.batchSize = l.research.batchFound + args.batch_size;
			logEvent(l, "main agent steered the running research");
			store.save(l);
		} else {
			startRun(store, l, loadConfig(), args.batch_size, args.agents);
		}
		return text(`${status(l)}\n\nCall check_research to collect angles.`);
	},
);

server.registerTool(
	"stop_research",
	{
		description: "Pause the research agent now. Angles found so far are kept; resume_research continues later.",
		inputSchema: { id },
	},
	async (args) => {
		const l = store.get(args.id);
		const stopped = stopRun(store, l, "stopped_by_main_agent");
		return text(`${status(l)}\n\n${stopped ? "Research stopped." : "Research was not running."}`);
	},
);

server.registerTool(
	"get_ledger",
	{
		description:
			"Return the full shared ledger: problem, scope, findings, everything tested with outcomes, and angles awaiting test. Use after your context was compacted. Omit id to list investigations.",
		inputSchema: { id: id.optional() },
	},
	async (args) => {
		if (!args.id) return text(`Investigations in ${stateDir()}:\n${store.list().join("\n") || "(none)"}`);
		const l = store.get(args.id);
		return text(`${status(l)}\n\n${renderLedger(l)}`);
	},
);

export async function startServer(): Promise<void> {
	await server.connect(new StdioServerTransport());
}
