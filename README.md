# every-possible-angle

An MCP server that gives your coding agent a background research team when it runs out of approaches. The main agent works on the code and tests ideas; the researchers keep searching the web, turn what they learn into new probes, and build on the test results.

## Purpose

Start an investigation with the task, constraints and everything already tried. One or more research agents then work alongside the main agent. As suggestions arrive, the main agent can test them immediately while research continues, and report what worked, failed or revealed something new.

Both sides read and update a shared, persistent ledger: the main agent contributes scope, findings and test outcomes; the researchers contribute insights, sources, open leads and proposed angles. They do not share an identical private conversation. The ledger keeps their working context aligned across model handoffs, context compaction and server restarts.

New research reaches the main agent through `check_research`, which can wait for an update and return it into the chat. This is currently tool-based feedback, not automatic unsolicited context injection. Each batch pauses after its target is reached; the main agent can stop it earlier or resume another batch as work continues.

Optional refusal fallback lets the primary research model judge its last four turns when it stops without using a tool. If it refused the task, that refusal is not passed to the main agent. Research restarts from the opening ledger turn on a configured uncensored model for four tool-calling turns, then returns automatically to the primary model without another user prompt. The shared findings survive the restart. This limits uncensored-model usage; whether it saves money depends on the providers and model prices.

See [the research loop](#the-research-loop) and [refusal fallback](#search-and-refusal-fallback) for the controls and limitations.

## Local installation first

**Not published. Do not expect `npx every-possible-angle` to work from the registry yet.** The package is marked `private: true`; no install or setup command publishes anything.

Requires **Node.js 24 or newer** and npm. Bun is not needed to install or run the package.

From this checkout:

```sh
npm install
npm pack
npm install --global ./every-possible-angle-0.1.0.tgz
every-possible-angle setup --local
```

If global npm installation is not writable, install to your own directory:

```sh
npm install --prefix "$HOME/.local/share/every-possible-angle" ./every-possible-angle-0.1.0.tgz
"$HOME/.local/share/every-possible-angle/node_modules/.bin/every-possible-angle" setup --local
```

Or exercise the tarball directly through npm exec/npx, without any registry publication:

```sh
npx --yes --package ./every-possible-angle-0.1.0.tgz every-possible-angle setup --local
```

`--local` registers the installed Node entrypoint. Private test packages always use local registration, even if that flag is omitted. Keep that installation in place while testing; removing it removes the file your coding agent launches.

After you approve publication, the intended public entrypoint is `npx every-possible-angle setup`, and registrations can launch `npx -y every-possible-angle@VERSION serve`. The current private package does not register a nonexistent registry release.

## Terminal setup

Run `every-possible-angle setup` in your terminal, not through an MCP tool. Ctrl+C cancels. Setup is grouped into Models, Search and Coding agents, with wrapped explanations above short questions. Before asking about fallback, it explains the refusal check, temporary model switch, automatic return, extra costs, shared context and disabled behaviour. The wizard asks for:

1. Whether refusal detection and uncensored fallback should be enabled. It is off by default on a new installation.
2. An optional, unchecked compatibility acknowledgement when fallback is on: **“I understand that refusal fallback might not work with these models.”**
3. A primary provider and API key. Keys are masked. Model IDs are fetched from `GET BASE_URL/models` and searchable by typing.
4. When fallback is on, a second, uncensored model connection. It may use the same provider/key, but both model selections are required. The wizard asks you to check tool support and that this is a suitably matched uncensored model.
5. At least one search provider key: Tavily, Exa, Firecrawl. Every selected provider is used.
6. Which detected coding agents should receive a registration. Nothing silently edits every installed client.

At least one research model and one search key are required. Fallback off permits any research model family. With fallback on, the default filter permits recognised Chinese families including MiMo, GLM, Qwen, DeepSeek, Kimi and MiniMax; it rejects recognised Claude/Anthropic, GPT/OpenAI, Gemini/Google identifiers and unrecognised families. The optional acknowledgement bypasses that filter. The same rule applies to manually entered model IDs and runtime environment overrides, not just the catalogue menu.

These are **compatibility heuristics, not proof** that closed models cannot work or Chinese models will work. Western closed-model families include Anthropic Claude, OpenAI GPT/o-series and Google Gemini. Their providers may apply additional safety checks or classifiers that interrupt the automatic model-switching flow. Chinese-model providers can filter requests too; origin alone does not establish compatibility. The uncensored fallback should be similar in size, reasoning ability, tool support and writing style to the primary model. `/models` cannot establish size, writing style or whether a model is uncensored. Consult the model cards. Registration/listing support alone does not prove tool-call compatibility.

When `/models` is unsupported, empty, or inaccessible, setup offers retry or manual model entry. Manual entry does not bypass the compatibility rule. Fireworks may only list active deployments at `/models`.

### Provider choices

Primary suggestions include OpenRouter, Fireworks, DeepInfra, Together AI, Groq and Vultr, drawn from [omp's provider registry](https://github.com/can1357/oh-my-pi/blob/main/packages/catalog/src/provider-models/openai-compat.ts) and provider docs. The fallback providers are also usable as primary providers:

- [Abliteration.ai](https://docs.abliteration.ai/api/introduction)
- [Silk Compute](https://silkcompute.com/docs/models)
- [Audn](https://platform.audn.ai/docs/openapi.yaml)
- [Arli AI](https://www.arliai.com/docs/api)
- [NanoGPT](https://nano-gpt.com)
- [Venice AI](https://docs.venice.ai)
- [AnonRouter](https://docs.anonrouter.ai/api-reference)

Both selections include **Other OpenAI-compatible endpoint**: enter its base URL and key to load `/models`. The endpoint must support `/chat/completions` and tool calls. Native Anthropic/Gemini APIs need an OpenAI-compatible gateway, regardless of whether the model-family override is enabled. Local endpoints may have no API key.

## Saved configuration and prompts

The wizard stores keys in `~/.config/every-possible-angle/config.json` (or `$XDG_CONFIG_HOME/every-possible-angle/config.json`), with mode 0600 on POSIX. They are plaintext local credentials, not an encrypted keychain. Registrations contain the config path, not copies of the keys. `EPA_CONFIG_FILE` selects a different file. Invalid existing settings are not overwritten without an explicit setup confirmation; malformed client configs are never overwritten.

Your prompt files are next to that config:

- `system.md`: your system prompt, initially empty. Sent as the system role when nonempty.
- `preferences.md`: the researcher's operating instructions. Copied from the package on first setup, never overwritten on reconfiguration.

Both are re-read every model turn. `EPA_SYSTEM_FILE` and `EPA_PREFERENCES_FILE` override their paths. Without personal files, the checkout/package prompts are used.

MiMo receives preferences as a `developer` message by default; other newly configured models use a labelled system section. The system prompt is requested to outrank preferences, but this is not guaranteed by every provider/model. Avoid contradictions between files.

## Coding-agent startup

Setup detects clients through their config directories or PATH executables and offers registrations for:

| Client | User configuration |
| --- | --- |
| omp | `~/.omp/agent/mcp.json` (or `PI_CODING_AGENT_DIR/mcp.json`) |
| Claude Code | `~/.claude.json` |
| Cursor | `~/.cursor/mcp.json` |
| Codex | `~/.codex/config.toml` |

Other settings and servers are preserved. Codex TOML comments/formatting may be rewritten while preserving settings. Setup prints the launch specification for other MCP clients. Restart the selected client and accept any MCP trust/approval prompt it requires.

The client starts the stdio MCP process when it loads the registration; **no paid research starts at startup**. Research starts only through `start_investigation` or `resume_research`. The agent learns when to invoke it from the MCP server instructions and tool descriptions; registration cannot force an arbitrary coding agent to use it. No shell startup hooks or daemons are installed.

## The research loop

```mermaid
sequenceDiagram
    participant M as Main coding agent
    participant S as MCP server
    participant R as Researchers
    M->>S: start_investigation(problem, scope, already_tried, agents)
    S->>R: start research batch
    R->>S: propose first angle
    M->>S: check_research
    S-->>M: new angles and activity
    par Test while research continues
        M->>M: run probes
        M->>S: report_results(outcomes, findings, scope)
    and Build on evidence
        R->>R: search, read, record insights
        R->>S: propose more angles
    end
```

| Tool | Purpose |
| --- | --- |
| `start_investigation` | Create a ledger and start a batch. `agents` selects 1–4 parallel researchers. |
| `check_research` | Wait for the first new angle or a pause, up to `wait_seconds`. Research keeps running after it returns. |
| `report_results` | Record outcomes, append findings, replace scope, or add independently tried approaches, including mid-run. |
| `resume_research` | Start another batch or steer a running one. Agent count changes take effect on the next batch. |
| `stop_research` | Pause all researchers; keep everything learned. |
| `get_ledger` | Recover a full investigation or list investigations after context compaction. |

The default batch target is 5 new angles across all researchers. Each parallel researcher gets its own conversation and lens: mechanisms, prior reports, observation, or workarounds. They share one ledger; activity is tagged `[R1]`, `[R2]`, etc. Requests share a concurrency limiter.

Each ledger is an atomic JSON file under `.angles/` in the MCP working directory (`EPA_STATE_DIR` overrides it). Keep using the same directory to recover an investigation after restarting. Queries, test outcomes, linked insights and open leads persist; the researcher sees a fresh ledger every turn. Old tool rounds can be dropped without losing those records. Outcomes strengthen or weaken the insights behind a proposed angle. Title matching rejects identical proposals; semantic duplication and factual accuracy still depend on the models.

## Search and refusal fallback

Every search queries configured Tavily, Exa and Firecrawl providers concurrently; results are deduplicated by URL and rank-fused, with provider attribution. A single provider failing does not discard other results. Page extraction tries Tavily, then Exa, then Firecrawl.

With refusal fallback enabled, a prose-only research stop is judged by the **primary model**, in a separate single-task call. The judge sees the problem and last four agent turns and must return JSON containing `refused` and `reason`. It distinguishes refusing to continue from finishing, apologising, finding nothing, quoting a refusal, or asking for clarification. Provider `content_filter` stops count directly. Judge errors are treated as ordinary stops rather than forcing a model switch.

A judged refusal is not forwarded to the main agent. The researcher discards its transcript back to the opening ledger turn and switches temporarily to the uncensored fallback for four tool-calling agent turns. Keeping that role brief limits uncensored-model usage and cost; actual savings depend on model prices. It then automatically returns to the main research model (normally non-uncensored), with the conversation intact and without another user prompt. Insights and outcomes survive in the ledger. Fallback errors return to the primary; repeated refusals eventually pause the run. When fallback is off, this judgement/model-switch path is off too.

## Environment and existing omp users

Environment overrides win over saved setup. If no setup file exists, the existing omp `models.yml` and `.env` integration still works. The package does not copy omp credentials into the project.

| Variable | Purpose |
| --- | --- |
| `EPA_CONFIG_FILE` | Personal setup file. |
| `EPA_LLM_API_KEY`, `EPA_LLM_BASE_URL`, `EPA_LLM_MODEL` | Override the primary endpoint. |
| `EPA_FALLBACK_API_KEY`, `EPA_FALLBACK_BASE_URL`, `EPA_FALLBACK_MODEL` | Override the fallback endpoint. |
| `EPA_REFUSAL_FALLBACK=0` or `1` | Explicitly disable/enable fallback. |
| `EPA_ALLOW_INCOMPATIBLE_PRIMARY=1` | Explicit acknowledgement bypassing the fallback model-family restriction. |
| `EPA_LLM_PREFERENCE_ROLE`, `EPA_FALLBACK_PREFERENCE_ROLE` | `developer` or `system`. |
| `EPA_LLM_OMP_PROVIDER`, `EPA_FALLBACK_OMP_PROVIDER` | Legacy omp provider entries (defaults `vultr`, `silkcompute`). |
| `TAVILY_API_KEY`, `EXA_API_KEY`, `FIRECRAWL_API_KEY` | Search-key overrides. |
| `EPA_SYSTEM_FILE`, `EPA_PREFERENCES_FILE` | Prompt-file overrides. |
| `EPA_STATE_DIR` | Investigation storage. |
| `EPA_FALLBACK_TURNS` | Tool-calling turns before returning (default 4). |
| `EPA_LLM_CONCURRENCY` | Concurrent model requests (default 3). |
| `EPA_CONTEXT_CHARS` | Transcript-compaction threshold (default 120000). |
| `EPA_MAX_TURNS` | Model turns per researcher per batch (default 40). |

The main model, fallback, search keys, turn cap and context threshold can fall back to omp's `.env`; prompt/state paths and compatibility override flags are process environment settings.
