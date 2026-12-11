# Agent usage telemetry (preview)

A run's real cost is what the model provider charged for it. The coding agents measure that themselves: Claude Code counts the cost and tokens of every API request, by model and by agent. With your yes, `nodrail apply` turns that telemetry on and points it at the Nodrail the project uses, so every run in the console shows what it cost, measured, next to anything an agent reported about itself.

> The `telemetry:` fields, with examples: [Telemetry](objects/telemetry.md).

## It is opt-in, and it changes your own settings

Claude Code ignores the telemetry switches in a repository's settings: `CLAUDE_CODE_ENABLE_TELEMETRY`, the `OTEL_*` exporters, endpoints and content switches have no effect in `.claude/settings.json` or `.claude/settings.local.json`, so a repository can't turn telemetry on or choose where it goes. They work only in your own Claude Code **user settings**, in managed settings, or in your shell. So `apply` writes them to your user settings, which every project on this machine shares, and only after you say yes:

- **The file.** `$CLAUDE_CONFIG_DIR/settings.json` when `CLAUDE_CONFIG_DIR` is set, else `~/.claude/settings.json`.
- **The question.** For a Claude Code project that is connected (`connect:` with `decide: cloud`) or reports to a Nodrail (`telemetry.traces.endpoint` ending in `/api/v1/otlp/v1/traces`, with a `bearer` token), `apply` at a terminal asks once: _Send this machine's Claude Code usage (cost, tokens, model; no prompts) to `<origin>`? This changes your personal Claude Code settings._ The answer is remembered for this project, on this machine, in `~/.nodrail/usage-telemetry.json` (never in the project, whose files may be shared), so later applies don't ask again.
- **Flags.** `nodrail apply --usage-telemetry` says yes, `--no-usage-telemetry` says no, and both are remembered too. `nodrail plan` takes the same flags, to show what apply would do.
- **Without a terminal** (a script, `--yes` or `--json`) and without a flag, apply skips it and says so: `skipped: apply couldn't ask …`. Nothing is remembered, so the next apply at a terminal asks.

`plan` shows the change on its own line, under **Outside this project: your Claude Code user settings**, with the file's path: `+` or `~` when apply would set the entries, `=` when they are already there or you said no, `?` when apply will ask or couldn't, `!` when it would leave them as they are (below), `-` when it takes them out.

## What apply writes

In your user settings, `apply` merges only these into `env`, and sets `otelHeadersHelper`. Every other key, and every other `env` entry, stays as it was; so do the file's indentation and its permissions (it is written to a new file beside it, then renamed over it). A settings file that is a link isn't written, since that would replace the link.

| `env` entry                                                                                                                               | Value                  |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| `CLAUDE_CODE_ENABLE_TELEMETRY`                                                                                                            | `1`                    |
| `OTEL_METRICS_EXPORTER`, `OTEL_LOGS_EXPORTER`                                                                                             | `otlp`                 |
| `OTEL_EXPORTER_OTLP_PROTOCOL`                                                                                                             | `http/protobuf`        |
| `OTEL_EXPORTER_OTLP_ENDPOINT`                                                                                                             | `<origin>/api/v1/otlp` |
| `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE`                                                                                       | `delta`                |
| `OTEL_METRICS_INCLUDE_SESSION_ID`                                                                                                         | `true`                 |
| `OTEL_METRICS_INCLUDE_ACCOUNT_UUID`, `OTEL_METRICS_INCLUDE_VERSION`, `OTEL_METRICS_INCLUDE_ENTRYPOINT`, `OTEL_METRICS_INCLUDE_REPOSITORY` | `false`                |
| `OTEL_LOG_USER_PROMPTS`, `OTEL_LOG_TOOL_DETAILS`, `OTEL_LOG_TOOL_CONTENT`, `OTEL_LOG_ASSISTANT_RESPONSES`, `OTEL_LOG_RAW_API_BODIES`      | `0`                    |

and `"otelHeadersHelper": "nodrail otel-headers"` (with the full path of the `nodrail` that applied). In the project's own `.claude/settings.json`, which Claude Code does read for it, `apply` sets only `OTEL_RESOURCE_ATTRIBUTES` to `nodrail.project.id=<id>,nodrail.environment=<slug>`, when the project has an id or an environment. An earlier `apply` wrote all of these into `.claude/settings.json`, where Claude Code ignores them; the next `apply` takes them out of there.

**No secret is written to any file.** Claude Code runs the helper at start and every 29 minutes, in the folder the session runs in, and sends what it prints as headers. One user settings file serves every project here, so the helper names no project: it walks up from that folder (or from `CLAUDE_PROJECT_DIR`, when set) to the nearest folder holding `nodrail.yaml`, `.nodrail/connect.json` or `.nodrail/telemetry.json`. When that project said yes and its usage goes through these settings, it prints (a git worktree or second checkout of a project that said yes is the same project, by the `id` in its `nodrail.yaml`, unless that folder itself said no; `nodrail apply` there still sets up its own hook and connection) `{"Authorization":"Bearer …"}`: the machine's credential for a connected project, read from this machine's credential store, or the reporting token from your environment for local reporting. It prints nothing at all:

- outside a Nodrail project, or in one that said no or isn't set up through these settings;
- when the exporter would send somewhere else: an `OTEL_EXPORTER_OTLP_*ENDPOINT` in its environment, in the user settings or in a managed-settings file that isn't that project's Nodrail.

When the helper prints nothing, Claude Code treats it as a failed helper and exports nothing from that session (checked with Claude Code 2.1.332: `First logs export: FAILED`), and shows `otelHeadersHelper failed; telemetry is not being exported` once in an interactive session, or on stderr with `-p`. So Claude Code sessions in your other folders send nothing anywhere, and no project's credential reaches another project's Nodrail. The run key isn't a resource attribute (it changes per session): Nodrail joins usage to runs by the session, as the hook reports which session works in which run.

### Several projects on one machine

Every project that says yes relies on the same entries. They name one Nodrail: if a second project uses another origin, `apply` keeps the first one's and leaves the settings as they are, and `plan` says why (`! … it already sends Claude Code usage to <origin> for another Nodrail project on this machine …: left as is, so this project's usage isn't sent`). That project's sessions then get no header. Destroy the other projects here, or use one Nodrail for them, to switch.

### What is yours stays yours

`apply` never overwrites telemetry settings that are yours. If your user settings already set one of these `env` entries to something else (an `OTEL_LOG_*` switch that logs prompts or tool content above all), or another `otelHeadersHelper`, `plan` shows `!` with the reason and `apply` leaves the file alone; the rest of the project is still set up. An entry you already had with the same value stays yours, and `destroy` keeps it.

Claude Code merges `env` across its settings, and the project's `.claude/settings.json` and your `.claude/settings.local.json` rank above your user settings for the switches they may set. So if either turns on any of the five `OTEL_LOG_*` content switches (any value but `0`), or any of the four `OTEL_METRICS_INCLUDE_*` switches `apply` sets to `false` (any value but `false`), and you said yes, `plan` shows a conflict and `apply` stops: with Nodrail's exporter, that content or those account and install attributes would leave your machine for Nodrail. Turn it off there first.

## Undo it

- **For one project:** `nodrail apply --no-usage-telemetry`, or `nodrail destroy`, which also forgets the answer. Nodrail's entries leave your user settings once no other applied project on this machine relies on them; until then `plan` and `destroy` say which ones still do.
- **For good:** set `telemetry.agent_usage: false` in `nodrail.yaml`; apply then doesn't ask, and takes out what it set.
- **By hand:** remove the entries above and `otelHeadersHelper` from your user settings, and `~/.nodrail/usage-telemetry.json`. Claude Code then exports nothing.

```yaml
telemetry:
  agent_usage: false
```

## For companies: managed settings instead

An organization can turn Claude Code's telemetry on for everyone with managed settings, and nobody has to answer: `managed-settings.json` in `/Library/Application Support/ClaudeCode/` on macOS, `/etc/claude-code/` on Linux and WSL, or `C:\Program Files\ClaudeCode\` on Windows (or a `managed-settings.d/*.json` file there, an MDM profile, or server-managed settings). Managed settings rank above everything else, and Claude Code then drops a developer's own endpoints. With people's machines enrolled in a connected project, use the same entries and the helper:

```json
{
  "env": {
    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
    "OTEL_METRICS_EXPORTER": "otlp",
    "OTEL_LOGS_EXPORTER": "otlp",
    "OTEL_EXPORTER_OTLP_PROTOCOL": "http/protobuf",
    "OTEL_EXPORTER_OTLP_ENDPOINT": "https://<your Nodrail>/api/v1/otlp",
    "OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE": "delta",
    "OTEL_METRICS_INCLUDE_SESSION_ID": "true",
    "OTEL_METRICS_INCLUDE_ACCOUNT_UUID": "false",
    "OTEL_METRICS_INCLUDE_VERSION": "false",
    "OTEL_METRICS_INCLUDE_ENTRYPOINT": "false",
    "OTEL_METRICS_INCLUDE_REPOSITORY": "false",
    "OTEL_LOG_USER_PROMPTS": "0",
    "OTEL_LOG_TOOL_DETAILS": "0",
    "OTEL_LOG_TOOL_CONTENT": "0",
    "OTEL_LOG_ASSISTANT_RESPONSES": "0",
    "OTEL_LOG_RAW_API_BODIES": "0"
  },
  "otelHeadersHelper": "nodrail otel-headers"
}
```

`nodrail otel-headers` must be on each machine's `PATH`. With an `OTEL_EXPORTER_OTLP_ENDPOINT` in a `managed-settings.json` (or `managed-settings.d/`) file, it prints a header inside a project connected to that Nodrail, with that machine's credential, without asking anyone; elsewhere it prints nothing. It can't read an MDM profile or server-managed settings, so with those it prints a header only for projects whose person said yes. Answer `--no-usage-telemetry` (or set `telemetry.agent_usage: false`) so `apply` doesn't also write the same entries to people's user settings. Leave out `OTEL_RESOURCE_ATTRIBUTES` here: it is per project, and a machine credential names the project anyway.

## Codex and Copilot

**Codex** isn't set up: Codex reads `[otel]` only from your own `~/.codex/config.toml`, never a project's, and its records carry your email and account ids; `plan` says so. To strip them, send it through [the collector](#strip-your-identity-first). If you configure Codex's exporter yourself (`[otel] exporter = { otlp-http = { endpoint = "<origin>/api/v1/otlp/v1/logs", protocol = "binary", headers = { authorization = "Bearer ${NODRAIL_TOKEN}" } } }`), Nodrail keeps its `codex.sse_event` token counts. **Copilot CLI** exports no usage telemetry Nodrail reads yet.

## What Nodrail keeps

`POST /api/v1/otlp/v1/metrics` and `POST /api/v1/otlp/v1/logs` take `application/x-protobuf` or `application/json`, at most 512 KiB and 5000 points per export, with a machine credential (`ndr_…`, scope `telemetry:write`) or a personal token (`ndp_…`, scope `inventory:write`). With a machine credential, the workspace, environment, project, agent and person come from the credential and the resource attributes are ignored. With a personal token, the person comes from the token, the environment from the resource attribute `nodrail.environment` (else the default one), and the project from `nodrail.project.id`, but only when the workspace already knows that project (enrolled, published, observed or reported). Usage that names any other project is kept as **No project**.

### What still leaves the machine

Claude Code's exporter sends more than Nodrail keeps, and not all of it can be turned off. With the settings above, it still sends:

- **Every metric and every event it has**, not only usage: `user_prompt` (the prompt redacted, its length kept), `tool_decision`, `tool_result` (tool names, decisions, durations, sizes), `api_error` and others. The content switches keep prompts, responses and tool input and output out of them; their names, counts and timings remain.
- **Standard attributes on each of them**: `user.email` when you sign in with an account (Claude Code has no switch for it), `organization.id`, `terminal.type`, and `session.id` as it is. `apply` turns off the ones that have a switch: the account id (`user.account_uuid`, on by default), the app version, the entrypoint and the repository.

Nodrail discards all of it on arrival: only the metrics and events in the next table are read, and of those only the attributes listed. Nothing else is read or stored. **But discarding on arrival doesn't keep it on your machine: without the collector below, your email leaves the machine with every metric and event.** If even that is too much to send, strip it first, say no when apply asks, or turn it off with `telemetry.agent_usage: false`.

### Strip your identity first

A local [OpenTelemetry Collector](https://opentelemetry.io/docs/collector/) can remove the identity before anything leaves. Nodrail ships a config to copy, [`examples/otel-collector/strip-identity.yaml`](../examples/otel-collector/strip-identity.yaml), in the `@nodrail/cli` package. It listens on `127.0.0.1:4318`, deletes `user.*` (`user.email`, `user.id`, `user.account_uuid`, `user.account_id`), `organization.id`, `terminal.type`, `host.name` and `host.id` from the resource and from every metric point and event, and sends the rest to your Nodrail. It is tested with otelcol-contrib 0.167.0.

1. Run it on the machine, with a personal token that can only report (`inventory:write`):

   ```sh
   NODRAIL_URL=https://<your Nodrail> NODRAIL_TOKEN=ndp_… \
     otelcol-contrib --config strip-identity.yaml
   ```

2. Keep `apply` from pointing Claude Code at Nodrail directly: answer `--no-usage-telemetry`, or set `telemetry.agent_usage: false`.
3. In your Claude Code user settings, under `env`, set `CLAUDE_CODE_ENABLE_TELEMETRY=1`, `OTEL_METRICS_EXPORTER=otlp`, `OTEL_LOGS_EXPORTER=otlp`, `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`, `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta` and `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318`, with no headers helper: the collector holds the token. For Codex, in `~/.codex/config.toml`: `[otel] exporter = { otlp-http = { endpoint = "http://127.0.0.1:4318/v1/logs", protocol = "binary" } }`.

With a personal token, the project comes from the resource attribute `nodrail.project.id`, which the collector keeps (see [What Nodrail keeps](#what-nodrail-keeps)). Since `apply` no longer sets it, add `OTEL_RESOURCE_ATTRIBUTES` = `nodrail.project.id=<the id in nodrail.yaml>` under `env` in the project's `.claude/settings.local.json`; without it, usage is kept as **No project**. The session and conversation ids pass through: Nodrail stores only their hashes.

### What is kept

Only these are kept; everything else is dropped unread:

| Signal | Name                                                     | Kept                                                                                                                                         |
| ------ | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| metric | `claude_code.cost.usage`                                 | the cost; `model`, `query_source` (main, subagent, auxiliary), `agent.name`, a hash of `session.id`                                          |
| metric | `claude_code.token.usage`                                | the same with the token `type` (input, output, cacheRead, cacheCreation)                                                                     |
| log    | `claude_code.api_request`                                | `cost_usd`, the four token counts, `model`, main/subagent/auxiliary, `agent.name`, a hash of `session.id`                                    |
| log    | `codex.sse_event` with `event.kind = response.completed` | uncached input, cached input and output tokens, `model`, a hash of `conversation.id`; Codex reports no cost, so Nodrail estimates it (below) |

Never read or stored: prompts, responses, tool input or output, error text, email addresses, account, user and organization ids, terminal, host and repository attributes. Raw session ids aren't stored with usage either, only their hash: Claude Code's exporter sends `session.id` as it is, and Nodrail hashes it on arrival. A point that matches but can't be read (no session, an unknown token type, a count that isn't a number) is counted in the answer's partial success (`rejectedDataPoints` or `rejectedLogRecords`); the rest of the export is kept.

Each point is kept once: a re-sent delta export adds nothing, a cumulative series keeps its latest total since its start (a restarted process starts a new one; a cumulative point with no start time is rejected, since its total couldn't be told apart from a new one), and an event is kept once by its request (Codex's, which name none, by their time and sequence). When a session sends both counters and events, only its events count, so nothing is counted twice. Measured usage is kept for a year, like runs.

**Estimated cost.** An event that reports tokens but no cost (every Codex response, and a Claude Code `api_request` without `cost_usd`) gets a cost estimated from its tokens at the model's published API price per million tokens of uncached input, cached input, cache writes and output (OpenAI's and Anthropic's, as of the date in the table). A Codex request is priced at the processing tier it asked for (`service_tier`: none or `default` is Standard, `priority` is Fast, which Codex uses by default for some models, `flex` is Flex). Cache writes are priced at the longest retention listed (OpenAI's 12h, Anthropic's 1h), so an estimate errs high rather than letting a budget run over. The estimate is kept marked as estimated, counts in spend, cost per PR and telemetry budgets like a reported cost, and reads "(estimated)" wherever a cost is shown; the API says how much of a cost is estimated in `estimated_cost_usd`. Use on a subscription isn't billed per token: the estimate is what the same tokens would cost on the API. A model or tier without a known price, a cache write whose price isn't listed, or an OpenAI prompt of 272K tokens or more (priced apart, and not read here) gets no estimate: its cost stays unknown, never zero. Its tokens are counted as unpriced (`unpriced_tokens` in the API), and a cost with any of them reads "some usage unpriced". Prices that change apply to estimates made from then on.

**Unpriced usage and USD budgets.** A telemetry budget on spend (`spend: { source: telemetry }`, in US cents) can't count tokens with no known price, such as those of a `-codex` model variant OpenAI's page doesn't price (`gpt-5.3-codex` is priced). So it fails closed, as unknown usage does for every budget: once its window has any tokens received with no known price, the budget stands as used up, its standing says how many (`unpricedTokens` on `GET /api/v1/runtime/budgets/standing`), and further work is denied with `Nodrail: budget run-spend can't count 1,000,000 tokens this run from a model with no known price, so it can't tell what was spent ($5.12 of $20.00 priced). Further work in this run is denied.` The console shows it as "tokens unpriced · work denied". The window holds until it resets (`per: day`) or a new run starts (`per: run`). To keep working, use a model with a known price, or give the budget a `model:` glob that leaves the unpriced model out. A token budget counts unpriced tokens like any others. Codex usage kept before Nodrail estimated costs reads as unpriced too, but never holds a budget.

## Where it shows

- **Activity → Runs** and each run's page: cost, tokens by type, by model and by main agent, subagents and auxiliary requests, labelled **Measured · agent telemetry**. A connected run counts only the sessions of its own machine: two machines working on the same branch have two runs with the same key, each with its own cost.
- **Runs → Reports** (local runs): the run's measured usage, and each step's figures as the agent reported them, labelled **agent-reported**.
- **Overview → Agents at work**: spend today (since midnight UTC) and cost per surviving PR over 30 days, next to the active, stuck and stopped runs and the runs changing the same files. As everywhere else (Insights, telemetry budgets' day windows), a point counts whole on the day its window ends: a delta counter exported just after midnight counts today in full, and a cumulative total counts in full while its latest export is today.
- **Activity → Live**: a session that still spends tokens without calling a tool is working, not idle. An event or a delta counter is new spend when it arrives. A cumulative counter is re-exported with the same total when nothing was spent, so it counts as spending only when its total rose since the session's last tool call: a session that exports cumulative counters only still reads as working while its totals rise.
- **Insights → What does agent work cost?**: spend by model, person, repo (the enrolled project), agent, and any [declared key](../../sdk/docs/runs.md#keys) shared with `share: cloud` (`by=key.issue`: the value each run's hook shared), over the same 7, 30 or 90 days as the rest of the page.
- The API: `GET /api/v1/runs/{id}/usage`, `usage` on `GET /api/v1/runs` and `GET /api/v1/reported/runs`, `GET /api/v1/insights/spend?range=24h|7d|30d|90d&by=model|person|project|agent|issue`, `spend_today` on `GET /api/v1/overview/dashboard`, and `usage` and `budgets` on `GET /api/v1/runs/{id}/overview`. `nodrail mcp` reads them with `get_spend`, `get_dashboard` and `get_run_overview` ([MCP](mcp.md)).
