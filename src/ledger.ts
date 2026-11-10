import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const OUTCOMES = ["worked", "failed", "partial", "inconclusive"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export interface Angle {
	id: string;
	title: string;
	rationale: string;
	howToTest: string;
	sources: string[];
	/** Insight ids this angle was derived from. */
	builtOn: string[];
	/** `main`: tried by the main agent on its own. `research`: proposed by the researcher. */
	origin: "main" | "research";
	status: "untested" | "tested";
	outcome?: Outcome;
	notes?: string;
	/** Whether the main agent has been shown this angle by check_research. */
	delivered: boolean;
}

/** Something the researcher learned from a search result or page. */
export interface Insight {
	id: string;
	text: string;
	source: string;
	connectsTo: string[];
	/**
	 * Grows when later insights or angles build on this one and when an angle
	 * built on it tests well; shrinks when such an angle fails. Orders the
	 * researcher's view so productive threads stay in front.
	 */
	weight: number;
}

/** An open question raised by an insight, to be chased by a later search. */
export interface Lead {
	id: string;
	text: string;
	open: boolean;
}

export interface LedgerEvent {
	seq: number;
	at: string;
	text: string;
}

export interface Ledger {
	id: string;
	createdAt: string;
	updatedAt: string;
	problem: string;
	scope: string;
	findings: string[];
	guidance: string;
	angles: Angle[];
	insights: Insight[];
	leads: Lead[];
	/** Web queries the researcher already ran; survives transcript compaction. */
	queries: string[];
	research: {
		state: "running" | "paused";
		reason: string;
		batchSize: number;
		batchFound: number;
		/** Researchers launched for the current or most recent batch. */
		agents: number;
	};
	events: LedgerEvent[];
	nextSeq: number;
	deliveredSeq: number;
	nextAngle: number;
	nextInsight: number;
	nextLead: number;
}

const MAX_EVENTS = 300;
const MAX_QUERIES = 200;
const SHOWN_INSIGHTS = 60;
const SHOWN_LEADS = 30;
const OUTCOME_WEIGHT: Record<Outcome, number> = { worked: 3, partial: 2, inconclusive: 0, failed: -1 };

export function logEvent(l: Ledger, text: string): void {
	l.events.push({ seq: l.nextSeq++, at: new Date().toISOString(), text });
	if (l.events.length > MAX_EVENTS) l.events.splice(0, l.events.length - MAX_EVENTS);
}

export function recordQuery(l: Ledger, query: string): void {
	l.queries.push(query);
	if (l.queries.length > MAX_QUERIES) l.queries.splice(0, l.queries.length - MAX_QUERIES);
}

function normalize(title: string): string {
	return title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export function findDuplicate(l: Ledger, title: string): Angle | undefined {
	const key = normalize(title);
	return l.angles.find((a) => normalize(a.title) === key);
}

function reinforce(l: Ledger, insightIds: string[], delta: number): void {
	for (const insight of l.insights) {
		if (insightIds.includes(insight.id)) insight.weight = Math.max(0, insight.weight + delta);
	}
}

/** Ids in `ids` that name no recorded insight. */
export function missingInsights(l: Ledger, ids: string[]): string[] {
	return ids.filter((id) => !l.insights.some((i) => i.id === id));
}

export function addAngle(l: Ledger, angle: Omit<Angle, "id" | "delivered">): Angle {
	const full: Angle = { ...angle, id: `A${l.nextAngle++}`, delivered: angle.origin === "main" };
	l.angles.push(full);
	reinforce(l, full.builtOn, 1);
	return full;
}

/** Marks an angle tested and feeds the outcome back into the insights it was built on. */
export function applyOutcome(l: Ledger, angle: Angle, outcome: Outcome, notes: string): void {
	angle.status = "tested";
	angle.outcome = outcome;
	angle.notes = notes;
	reinforce(l, angle.builtOn, OUTCOME_WEIGHT[outcome]);
}

export function addInsight(
	l: Ledger,
	input: { text: string; source: string; connectsTo: string[]; opens: string[]; closes: string[] },
): { insight: Insight; leads: Lead[] } {
	const insight: Insight = {
		id: `N${l.nextInsight++}`,
		text: input.text,
		source: input.source,
		connectsTo: input.connectsTo,
		weight: 1,
	};
	l.insights.push(insight);
	reinforce(l, input.connectsTo, 1);
	for (const lead of l.leads) {
		if (input.closes.includes(lead.id)) lead.open = false;
	}
	const leads = input.opens.map((text) => ({ id: `L${l.nextLead++}`, text, open: true }));
	l.leads.push(...leads);
	return { insight, leads };
}

export function renderAngle(a: Angle): string {
	const lines = [`${a.id} — ${a.title}`];
	if (a.status === "tested") lines[0] += ` [${a.outcome}]`;
	if (a.rationale) lines.push(`  why: ${a.rationale}`);
	if (a.status === "untested") lines.push(`  test: ${a.howToTest}`);
	if (a.notes) lines.push(`  result: ${a.notes}`);
	if (a.builtOn.length) lines.push(`  built on: ${a.builtOn.join(", ")}`);
	if (a.sources.length) lines.push(`  sources: ${a.sources.join(" ")}`);
	return lines.join("\n");
}

/** The shared view: identical for the main agent and the researcher. */
export function renderLedger(l: Ledger): string {
	const tested = l.angles.filter((a) => a.status === "tested");
	const untested = l.angles.filter((a) => a.status === "untested");
	// Strongest first, newest breaking ties, so the view favours threads that keep paying off.
	const insights = l.insights
		.map((insight, index) => ({ insight, index }))
		.sort((a, b) => b.insight.weight - a.insight.weight || b.index - a.index)
		.slice(0, SHOWN_INSIGHTS)
		.map(({ insight: i }) => {
			const links = i.connectsTo.length ? ` (connects ${i.connectsTo.join(", ")})` : "";
			return `${i.id} [weight ${i.weight}] ${i.text}${links}${i.source ? ` — ${i.source}` : ""}`;
		});
	const leads = l.leads.filter((lead) => lead.open).slice(-SHOWN_LEADS);
	const section = (title: string, body: string) => `## ${title}\n${body || "(none)"}`;
	return [
		section("PROBLEM", l.problem),
		section("SCOPE (maintained by the main agent)", l.scope),
		section("FINDINGS FROM TESTS", l.findings.map((f) => `- ${f}`).join("\n")),
		section("GUIDANCE FROM THE MAIN AGENT", l.guidance),
		section(`TESTED — do not propose again (${tested.length})`, tested.map(renderAngle).join("\n")),
		section(
			`PROPOSED, AWAITING TEST — do not propose again (${untested.length})`,
			untested.map(renderAngle).join("\n"),
		),
		section(`WHAT THE RESEARCH HAS LEARNED (${l.insights.length}, strongest first)`, insights.join("\n")),
		section("OPEN LEADS — unanswered questions worth a search", leads.map((lead) => `${lead.id} ${lead.text}`).join("\n")),
		section("WEB QUERIES ALREADY RUN", l.queries.map((q) => `- ${q}`).join("\n")),
	].join("\n\n");
}

export class Store {
	private cache = new Map<string, Ledger>();
	private waiters = new Map<string, Set<() => void>>();

	constructor(private dir: string) {}

	private path(id: string): string {
		return join(this.dir, `${id}.json`);
	}

	create(problem: string, scope: string): Ledger {
		const slug = normalize(problem).split(" ").slice(0, 4).join("-") || "investigation";
		const now = new Date().toISOString();
		const l: Ledger = {
			id: `${slug}-${randomBytes(2).toString("hex")}`,
			createdAt: now,
			updatedAt: now,
			problem,
			scope,
			findings: [],
			guidance: "",
			angles: [],
			queries: [],
			insights: [],
			leads: [],
			research: { state: "paused", reason: "not_started", batchSize: 0, batchFound: 0, agents: 0 },
			events: [],
			nextSeq: 1,
			deliveredSeq: 0,
			nextAngle: 1,
			nextInsight: 1,
			nextLead: 1,
		};
		this.cache.set(l.id, l);
		return l;
	}

	get(id: string): Ledger {
		const cached = this.cache.get(id);
		if (cached) return cached;
		if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`Invalid investigation id: ${id}`);
		let text: string;
		try {
			text = readFileSync(this.path(id), "utf8");
		} catch {
			throw new Error(`Unknown investigation "${id}". Known: ${this.list().join(", ") || "(none)"}`);
		}
		const l = JSON.parse(text) as Ledger;
		// First load in this process: any run recorded as live died with the previous server.
		if (l.research.state === "running") {
			l.research.state = "paused";
			l.research.reason = "server_restarted";
		}
		this.cache.set(id, l);
		return l;
	}

	list(): string[] {
		try {
			return readdirSync(this.dir)
				.filter((f) => f.endsWith(".json"))
				.map((f) => f.slice(0, -5));
		} catch {
			return [];
		}
	}

	/** Persist atomically and wake anyone long-polling this ledger. */
	save(l: Ledger): void {
		l.updatedAt = new Date().toISOString();
		mkdirSync(this.dir, { recursive: true });
		const tmp = `${this.path(l.id)}.tmp`;
		writeFileSync(tmp, JSON.stringify(l, null, 2));
		renameSync(tmp, this.path(l.id));
		const set = this.waiters.get(l.id);
		if (set) {
			this.waiters.delete(l.id);
			for (const wake of set) wake();
		}
	}

	/** Resolves on the next save of this ledger, or after `ms`. */
	waitForChange(id: string, ms: number): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		const set = this.waiters.get(id) ?? new Set();
		this.waiters.set(id, set);
		const wake = () => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(() => {
			set.delete(wake);
			resolve();
		}, ms);
		set.add(wake);
		return promise;
	}
}
