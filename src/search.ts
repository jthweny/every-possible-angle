export const SEARCH_PROVIDERS = ["tavily", "exa", "firecrawl"] as const;
export type SearchProvider = (typeof SEARCH_PROVIDERS)[number];
export type SearchKeys = Partial<Record<SearchProvider, string>>;

interface Hit {
	url: string;
	title: string;
	snippet: string;
}

interface Backend {
	search(key: string, query: string, signal: AbortSignal): Promise<Hit[]>;
	read(key: string, url: string, signal: AbortSignal): Promise<string>;
}

const PER_PROVIDER = 6;
const MERGED_RESULTS = 10;
const PAGE_CHARS = 12_000;
const SNIPPET_CHARS = 700;
/** Reciprocal-rank-fusion constant: damps the gap between adjacent ranks. */
const RRF_K = 10;

async function post<T>(url: string, headers: Record<string, string>, body: object, signal: AbortSignal): Promise<T> {
	const res = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify(body),
		signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
	});
	if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
	return (await res.json()) as T;
}

const BACKENDS: Record<SearchProvider, Backend> = {
	tavily: {
		async search(key, query, signal) {
			const data = await post<{ results: { url: string; title: string; content: string }[] }>(
				"https://api.tavily.com/search",
				{ authorization: `Bearer ${key}` },
				{ query, max_results: PER_PROVIDER, search_depth: "advanced" },
				signal,
			);
			return data.results.map((r) => ({ url: r.url, title: r.title, snippet: r.content }));
		},
		async read(key, url, signal) {
			const data = await post<{ results: { raw_content: string }[]; failed_results?: { error: string }[] }>(
				"https://api.tavily.com/extract",
				{ authorization: `Bearer ${key}` },
				{ urls: [url] },
				signal,
			);
			const page = data.results[0];
			if (!page) throw new Error(data.failed_results?.[0]?.error ?? "no content extracted");
			return page.raw_content;
		},
	},
	exa: {
		async search(key, query, signal) {
			const data = await post<{ results: { url: string; title: string | null; highlights?: string[] }[] }>(
				"https://api.exa.ai/search",
				{ "x-api-key": key },
				{ query, numResults: PER_PROVIDER, contents: { highlights: true } },
				signal,
			);
			return data.results.map((r) => ({ url: r.url, title: r.title ?? r.url, snippet: (r.highlights ?? []).join(" … ") }));
		},
		async read(key, url, signal) {
			const data = await post<{ results: { text?: string }[] }>(
				"https://api.exa.ai/contents",
				{ "x-api-key": key },
				{ urls: [url], text: true },
				signal,
			);
			return data.results[0]?.text ?? "";
		},
	},
	firecrawl: {
		async search(key, query, signal) {
			const data = await post<{ data: { web?: { url: string; title?: string; description?: string }[] } }>(
				"https://api.firecrawl.dev/v2/search",
				{ authorization: `Bearer ${key}` },
				{ query, limit: PER_PROVIDER },
				signal,
			);
			return (data.data.web ?? []).map((r) => ({ url: r.url, title: r.title ?? r.url, snippet: r.description ?? "" }));
		},
		async read(key, url, signal) {
			const data = await post<{ data: { markdown?: string } }>(
				"https://api.firecrawl.dev/v2/scrape",
				{ authorization: `Bearer ${key}` },
				{ url, formats: ["markdown"], onlyMainContent: true },
				signal,
			);
			return data.data.markdown ?? "";
		},
	},
};

function configured(keys: SearchKeys): [SearchProvider, string][] {
	return SEARCH_PROVIDERS.flatMap((name) => {
		const key = keys[name];
		return key ? [[name, key] as [SearchProvider, string]] : [];
	});
}

/**
 * Queries every configured provider at once and fuses the rankings. A URL
 * several engines agree on outranks one that a single engine put first. One
 * provider failing is reported in the output; all failing throws.
 */
export async function search(keys: SearchKeys, query: string, signal: AbortSignal): Promise<string> {
	const providers = configured(keys);
	const settled = await Promise.allSettled(providers.map(([name, key]) => BACKENDS[name].search(key, query, signal)));

	const merged = new Map<string, Hit & { providers: SearchProvider[]; score: number }>();
	const failures: string[] = [];
	settled.forEach((outcome, i) => {
		const name = providers[i]![0];
		if (outcome.status === "rejected") {
			failures.push(`${name}: ${outcome.reason instanceof Error ? outcome.reason.message : outcome.reason}`);
			return;
		}
		outcome.value.forEach((hit, rank) => {
			const key = hit.url.replace(/#.*$/, "").replace(/\/$/, "");
			const entry = merged.get(key) ?? { ...hit, snippet: "", providers: [], score: 0 };
			entry.providers.push(name);
			entry.score += 1 / (RRF_K + rank);
			if (hit.snippet.length > entry.snippet.length) entry.snippet = hit.snippet;
			merged.set(key, entry);
		});
	});
	if (failures.length === providers.length) throw new Error(`every search provider failed — ${failures.join("; ")}`);

	const ranked = [...merged.values()].sort((a, b) => b.score - a.score).slice(0, MERGED_RESULTS);
	const body = ranked.length
		? ranked.map((r) => `${r.title}\n${r.url}  [${r.providers.join(", ")}]\n${r.snippet.slice(0, SNIPPET_CHARS)}`).join("\n\n")
		: "No results. Rephrase: different terms, exact error text, or the underlying mechanism.";
	return failures.length ? `${body}\n\n(unavailable this query — ${failures.join("; ")})` : body;
}

/** Tries each configured provider in turn until one returns page text. */
export async function fetchPage(keys: SearchKeys, url: string, signal: AbortSignal): Promise<string> {
	const failures: string[] = [];
	for (const [name, key] of configured(keys)) {
		try {
			const text = (await BACKENDS[name].read(key, url, signal)).trim();
			if (text) return text.length > PAGE_CHARS ? `${text.slice(0, PAGE_CHARS)}\n[truncated at ${PAGE_CHARS} of ${text.length} chars]` : text;
			failures.push(`${name}: empty page`);
		} catch (err) {
			if (signal.aborted) throw err;
			failures.push(`${name}: ${err instanceof Error ? err.message : err}`);
		}
	}
	return `Could not read ${url} — ${failures.join("; ")}`;
}
