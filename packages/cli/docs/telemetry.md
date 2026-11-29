# Agent usage telemetry (preview)

A run's real cost is what the model provider charged for it. The coding agents measure that themselves: Claude Code counts the cost and tokens of every API request, by model and by agent. `nodrail apply` turns that telemetry on and points it at the Nodrail the project uses, so every run in the console shows what it cost, measured, next to anything an agent reported about itself.

## What apply sets up

For **Claude Code**, when the project is connected (`connect:` with `decide: cloud`) or reports to a Nodrail (`telemetry.traces.endpoint` ending in `/api/v1/otlp/v1/traces`, with a `bearer` token), `apply` adds these to `.claude/settings.json` and records them in `.nodrail/setup-state.json`:

| `env` entry                                                                                                                               | Value                                                |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `CLAUDE_CODE_ENABLE_TELEMETRY`                                                                                                            | `1`                                                  |
| `OTEL_METRICS_EXPORTER`, `OTEL_LOGS_EXPORTER`                                                                                             | `otlp`                                               |
| `OTEL_EXPORTER_OTLP_PROTOCOL`                                                                                                             | `http/protobuf`                                      |
| `OTEL_EXPORTER_OTLP_ENDPOINT`                                                                                                             | `<origin>/api/v1/otlp`                               |
| `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE`                                                                                       | `delta`                                              |
| `OTEL_METRICS_INCLUDE_SESSION_ID`                                                                                                         | `true`                                               |
| `OTEL_METRICS_INCLUDE_ACCOUNT_UUID`, `OTEL_METRICS_INCLUDE_VERSION`, `OTEL_METRICS_INCLUDE_ENTRYPOINT`, `OTEL_METRICS_INCLUDE_REPOSITORY` | `false`                                              |
| `OTEL_RESOURCE_ATTRIBUTES`                                                                                                                | `nodrail.project.id=<id>,nodrail.environment=<slug>` |
| `OTEL_LOG_USER_PROMPTS`, `OTEL_LOG_TOOL_DETAILS`, `OTEL_LOG_TOOL_CONTENT`, `OTEL_LOG_ASSISTANT_RESPONSES`, `OTEL_LOG_RAW_API_BODIES`      | `0`                                                  |

and `otelHeadersHelper` set to `nodrail otel-headers "${CLAUDE_PROJECT_DIR:-.}"`. Claude Code runs that helper at start and every 29 minutes; it prints the `Authorization` header: the machine's credential for a connected project, read from this machine's credential store, or the reporting token from your environment for local reporting. **No secret is written to any file.** Claude Code's documentation sets `CLAUDE_PROJECT_DIR` for hooks but doesn't say it does for `otelHeadersHelper`, and this hasn't been confirmed against a live session. So the helper doesn't depend on it: from the folder it's given (`.` when the variable is unset), it walks up to the nearest folder holding `nodrail.yaml`, `.nodrail/connect.json` or `.nodrail/telemetry.json`, and uses that project. A helper that fails means Claude Code sends no usage until it works again, so this keeps it working when Claude Code runs it from a folder inside the project. The run key isn't a resource attribute (it changes per session): Nodrail joins usage to runs by the session, as the hook reports which session works in which run.

`plan` lists it as part of the settings step: `agent usage telemetry → <origin> (metrics, logs; no prompts or tool content)`. `destroy` takes out exactly the entries `apply` added; an entry you already had, even with the same value, stays yours, and so does a headers helper you changed afterwards.

`apply` never overwrites telemetry settings that are yours: if `.claude/settings.json` already sets one of these `env` entries to something else (an `OTEL_LOG_*` switch that logs prompts or tool content above all), or another `otelHeadersHelper`, `plan` shows a conflict and `apply` stops. Claude Code merges `env` across its settings files, and your `.claude/settings.local.json` wins over the project's. So if it turns on any of the five `OTEL_LOG_*` content switches (any value but `0`), or any of the four `OTEL_METRICS_INCLUDE_*` switches `apply` sets to `false` (any value but `false`), `plan` shows a conflict too: with Nodrail's exporter, that content or those account and install attributes would leave your machine for Nodrail. Turn it off there first. Your user settings (`~/.claude/settings.json`) rank below the project's, so the project's `0` wins over them and they aren't checked. Managed (enterprise) settings rank above both and aren't read by `apply`.

To turn it off, set it in `nodrail.yaml`:

```yaml
telemetry:
  agent_usage: false
```

**Codex** isn't set up: its `[otel]` exporter takes only static headers, so the credential would have to be written into `.codex/config.toml`; `plan` says so. If you configure Codex's exporter yourself (`[otel] exporter = { otlp-http = { endpoint = "<origin>/api/v1/otlp/v1/logs", protocol = "binary", headers = { authorization = "Bearer ${NODRAIL_TOKEN}" } } }`), Nodrail keeps its `codex.sse_event` token counts. **Copilot CLI** exports no usage telemetry Nodrail reads yet.

## What Nodrail keeps

`POST /api/v1/otlp/v1/metrics` and `POST /api/v1/otlp/v1/logs` take `application/x-protobuf` or `application/json`, at most 512 KiB and 5000 points per export, with a machine credential (`ndr_…`, scope `telemetry:write`) or a personal token (`ndp_…`, scope `inventory:write`). With a machine credential, the workspace, environment, project, agent and person come from the credential and the resource attributes are ignored. With a personal token, the person comes from the token, the environment from the resource attribute `nodrail.environment` (else the default one), and the project from `nodrail.project.id`, but only when the workspace already knows that project (enrolled, published, observed or reported). Usage that names any other project is kept as **No project**.

### What still leaves the machine

Claude Code's exporter sends more than Nodrail keeps, and not all of it can be turned off. With the settings above, it still sends:

- **Every metric and every event it has**, not only usage: `user_prompt` (the prompt redacted, its length kept), `tool_decision`, `tool_result` (tool names, decisions, durations, sizes), `api_error` and others. The content switches keep prompts, responses and tool input and output out of them; their names, counts and timings remain.
- **Standard attributes on each of them**: `user.email` when you sign in with an account (Claude Code has no switch for it), `organization.id`, `terminal.type`, and `session.id` as it is. `apply` turns off the ones that have a switch: the account id (`user.account_uuid`, on by default), the app version, the entrypoint and the repository.

Nodrail discards all of it on arrival: only the metrics and events in the next table are read, and of those only the attributes listed. Nothing else is read or stored. If even that is too much to send, turn it off with `telemetry.agent_usage: false`.

### What is kept

Only these are kept; everything else is dropped unread:

| Signal | Name                                                     | Kept                                                                                                        |
| ------ | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| metric | `claude_code.cost.usage`                                 | the cost; `model`, `query_source` (main, subagent, auxiliary), `agent.name`, a hash of `session.id`         |
| metric | `claude_code.token.usage`                                | the same with the token `type` (input, output, cacheRead, cacheCreation)                                    |
| log    | `claude_code.api_request`                                | `cost_usd`, the four token counts, `model`, main/subagent/auxiliary, `agent.name`, a hash of `session.id`   |
| log    | `codex.sse_event` with `event.kind = response.completed` | uncached input, cached input and output tokens, `model`, a hash of `conversation.id`; Codex reports no cost |

Never read or stored: prompts, responses, tool input or output, error text, email addresses, account, user and organization ids, terminal, host and repository attributes. Raw session ids aren't stored with usage either, only their hash: Claude Code's exporter sends `session.id` as it is, and Nodrail hashes it on arrival. A point that matches but can't be read (no session, an unknown token type, a count that isn't a number) is counted in the answer's partial success (`rejectedDataPoints` or `rejectedLogRecords`); the rest of the export is kept.

Each point is kept once: a re-sent delta export adds nothing, a cumulative series keeps its latest total since its start (a restarted process starts a new one; a cumulative point with no start time is rejected, since its total couldn't be told apart from a new one), and an event is kept once by its request (Codex's, which name none, by their time and sequence). When a session sends both counters and events, only its events count, so nothing is counted twice. Measured usage is kept for a year, like runs.

## Where it shows

- **Activity → Runs** and each run's page: cost, tokens by type, by model and by main agent, subagents and auxiliary requests, labelled **Measured · agent telemetry**. A connected run counts only the sessions of its own machine: two machines working on the same branch have two runs with the same key, each with its own cost.
- **Runs → Reports** (local runs): the run's measured usage, and each step's figures as the agent reported them, labelled **agent-reported**.
- **Overview → Agents at work**: spend today (since midnight UTC) and cost per surviving PR over 30 days, next to the active, stuck and stopped runs and the runs changing the same files. As everywhere else (Insights, telemetry budgets' day windows), a point counts whole on the day its window ends: a delta counter exported just after midnight counts today in full, and a cumulative total counts in full while its latest export is today.
- **Activity → Live**: a session that still spends tokens without calling a tool is working, not idle. An event or a delta counter is new spend when it arrives. A cumulative counter is re-exported with the same total when nothing was spent, so it counts as spending only when its total rose since the session's last tool call: a session that exports cumulative counters only still reads as working while its totals rise.
- **Insights → What does agent work cost?**: spend by model, person, repo (the enrolled project) and agent, over the same 7, 30 or 90 days as the rest of the page.
- The API: `GET /api/v1/runs/{id}/usage`, `usage` on `GET /api/v1/runs` and `GET /api/v1/reported/runs`, `GET /api/v1/insights/spend?range=24h|7d|30d|90d&by=model|person|project|agent`, `spend_today` on `GET /api/v1/overview/dashboard`, and `usage` and `budgets` on `GET /api/v1/runs/{id}/overview`. `nodrail mcp` reads them with `get_spend`, `get_dashboard` and `get_run_overview` ([MCP](mcp.md)).
