# Roadmap contracts: telemetry, loops, coordination, spend, outcomes, one console

This is the shared contract for six milestones, each built in its own worktree. Names, tables, migration ranges, routes, scopes, attributes, rule syntax, CLI commands, ledger fields, DTOs and file ownership are fixed here. A team that must deviate says so in its report and does not quietly pick another name.

The product rules hold throughout:

- A hook answers within the 25 s host deadline, and the run lock waits at most 5 s. Nothing waits for a person. A limit may hold a call for a declared number of seconds while another call holds its slot.
- Enforcement denies with a clear reason, and the agent changes course and retries. There are no approvals and no `ask` outcome: "Nothing waits for a person; a rule allows or denies."
- Values never leave the machine. Only states, sha256 digests, counts, amounts and identifiers that are already allowed are sent.

## 0. Build order and branches

| Milestone                       | Branch       | Starts from             | Test database (`NODRAIL_TEST_DATABASE`) |
| ------------------------------- | ------------ | ----------------------- | --------------------------------------- |
| M1 Native agent telemetry       | `feat/rm-m1` | `feat/roadmap-base`     | `nodrail_rm_m1`                         |
| M4 Stuck loops and kill switch  | `feat/rm-m4` | `feat/rm-m1`            | `nodrail_rm_m4`                         |
| M5 Coordinating parallel agents | `feat/rm-m5` | `feat/rm-m1`            | `nodrail_rm_m5`                         |
| M2 Budgets on real spend        | `feat/rm-m2` | `feat/rm-m1`            | `nodrail_rm_m2`                         |
| M3 Cost per surviving PR        | `feat/rm-m3` | `feat/rm-m1`            | `nodrail_rm_m3`                         |
| M6 One console                  | `feat/rm-m6` | merge of M1+M4+M5+M2+M3 | `nodrail_rm_m6`                         |

M1 is the foundation. It adds `run` and `session` to the per-call access check, `run_sessions`, `runs.key_ref` and `usage_points`, and every later milestone reads them. If M4, M5, M2 or M3 starts before `feat/rm-m1` exists, it codes against section 2 exactly as written and rebases onto `feat/rm-m1` before its final test run. All five are integrated in the order M1, M4, M5, M2, M3, and M6 starts from the result.

Postgres for tests runs at `127.0.0.1:54330` (password `nodrail_local_only`). Each milestone uses only its own database from the table above.

## 1. Migrations

The newest existing migration is `9999940000000-EnrollmentAndAdmission.ts`. Each milestone creates new migrations only inside its own range, steps by `100000000` (for example `9999950000000`, `9999950100000`, …), and never edits an applied migration, including another milestone's.

| Milestone | Range (inclusive)                                                          |
| --------- | -------------------------------------------------------------------------- |
| M1        | `9999950000000` – `9999954999999`                                          |
| M4        | `9999960000000` – `9999964999999`                                          |
| M5        | `9999970000000` – `9999974999999`                                          |
| M2        | `9999980000000` – `9999984999999`                                          |
| M3        | `9999990000000` – `9999994999999`                                          |
| M6        | `9999996000000` – `9999997999999` (only if it needs one; reads should not) |

`9999998000000` and above stay free for whatever follows.

Every new table must:

- Be declared as an entity in its milestone's own `apps/web/src/server/db/<name>-entities.ts`, and registered with one `...named(<x>Tables),` line appended to the `entities` array in `apps/web/src/server/db/options.ts`, plus one import line.
- Match its migration exactly, so `pnpm --filter @nodrail/web db:check` reports no drift.
- Use row security exactly like `reported_events` (`9998300000000-Reporting.ts`):
  - `ENABLE` and `FORCE ROW LEVEL SECURITY`.
  - Policy `tenant` with `USING`/`WITH CHECK (workspace_id = nodrail.current_workspace_id())`.
  - `GRANT SELECT, INSERT[, UPDATE], DELETE … TO nodrail_app` and `GRANT SELECT … TO nodrail_member_read`.
  - Policy `maintenance` `FOR ALL TO nodrail_maintenance USING (true) WITH CHECK (true)`, with column-limited grants for retention.
- Have composite foreign keys through `workspace_id` (`inWorkspace`, `member` helpers), `ON DELETE RESTRICT`.

## 2. Schema, by owner

Digest formats used below:

- `run_ref`: `sha256(run key).hex[0:32]`, as `runRef()` in `packages/sdk/src/reporting-spans.ts` computes it.
- `session_ref`: `sha256(session id).hex[0:32]`, the same hash `runKey()` already uses for session pin files. Raw session ids are never stored. The server hashes `session.id` on ingest and discards it.
- `path digest`: `sha256(repo-relative POSIX path).hex`, 64 hex characters.
- `input_sha256`: `fingerprint(tool_input)` from `packages/sdk/src/protocol.ts`, in the form `sha256:<64 hex>`.

### M1

**`nodrail.runs` gains `key_ref text NOT NULL`.**

- A `BEFORE INSERT OR UPDATE OF key` trigger `runs_key_ref` sets it to `substr(encode(sha256(convert_to(key, 'UTF8')), 'hex'), 1, 32)`. The migration backfills it in batches like `EnrollmentAndAdmission` does.
- Index `runs_key_ref (workspace_id, environment_id, key_ref)`.
- The entity declares it `@Text({ insert: false, update: false }) keyRef`.
- This is what joins connected runs, local runs (`reported_events.run`) and PR outcomes on one value.

**`nodrail.run_sessions`** stores which session worked in which run (session ids on runs).

| Column                       | Type        | Notes                                                                               |
| ---------------------------- | ----------- | ----------------------------------------------------------------------------------- |
| id                           | uuid pk     |                                                                                     |
| workspace_id, environment_id | uuid        | FK environment                                                                      |
| installation_id              | uuid null   | set from an `ndr_` credential; FK installation                                      |
| user_id                      | uuid null   | set from an `ndp_` token or the installation's `enrollment_owner_id`; FK membership |
| project_id                   | uuid null   |                                                                                     |
| run_ref                      | text        | `^[0-9a-f]{32}$`                                                                    |
| run_id                       | uuid null   | the connected run, once one exists (no FK: retention keeps the row)                 |
| session_ref                  | text        | `^[0-9a-f]{32}$`                                                                    |
| first_seen_at, last_seen_at  | timestamptz | default `clock_timestamp()`                                                         |

- Unique `run_sessions_once (workspace_id, environment_id, session_ref, run_ref)`.
- Index `run_sessions_by_session (workspace_id, environment_id, session_ref)`.
- Index `run_sessions_by_run (workspace_id, environment_id, run_ref)`.
- Written from two places:
  - The access route, connected: the `run` and `session` query parameters.
  - Reporting ingest, local: the new optional span attribute `nodrail.session` on `nodrail.run.event` spans.

**`nodrail.usage_points`** stores measured usage, one row per kept data point and measure.

| Column                       | Type                | Notes                                                                                                     |
| ---------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------- |
| id                           | uuid pk             |                                                                                                           |
| workspace_id, environment_id | uuid                |                                                                                                           |
| installation_id, agent_id    | uuid null           | from an `ndr_` credential                                                                                 |
| user_id                      | uuid null           | from an `ndp_` token, or the installation's `enrollment_owner_id`                                         |
| project_id                   | uuid null           | from the credential's enrolled project; with `ndp_`, the resource attribute `nodrail.project.id`          |
| session_ref                  | text                | NOT NULL, `^[0-9a-f]{32}$` (points without `session.id` are rejected)                                     |
| run_ref                      | text null           | resolved from `run_sessions` at ingest, or later when the mapping arrives                                 |
| host                         | text                | `'claude-code' \| 'codex'`                                                                                |
| signal                       | text                | `'metric' \| 'log'`                                                                                       |
| source                       | text                | `'claude_code.cost.usage' \| 'claude_code.token.usage' \| 'claude_code.api_request' \| 'codex.sse_event'` |
| model                        | text null           | `^[A-Za-z0-9._:/@\[\]-]{1,100}$`                                                                          |
| agent_scope                  | text null           | `'main' \| 'subagent' \| 'auxiliary'` (`query_source`; plugin values map to `auxiliary`)                  |
| agent_name                   | text null           | `agent.name` (the subagent type, or `custom`), `^[a-z0-9][a-z0-9_:-]{0,62}$`                              |
| token_type                   | text null           | `'input' \| 'output' \| 'cacheRead' \| 'cacheCreation'`                                                   |
| tokens                       | bigint null         | ≥ 0                                                                                                       |
| cost_usd                     | numeric(20,10) null | ≥ 0                                                                                                       |
| temporality                  | text                | `'delta' \| 'cumulative' \| 'event'`                                                                      |
| window_start, window_end     | timestamptz         | `window_end >= window_start`. For events, both are the event time.                                        |
| point_key                    | text                | `^[0-9a-f]{64}$`                                                                                          |
| received_at                  | timestamptz         | `clock_timestamp()`                                                                                       |

Checks:

- `(tokens IS NULL) <> (cost_usd IS NULL)`
- `(token_type IS NULL) = (tokens IS NULL)`

Indexes:

- Unique `usage_points_once (workspace_id, point_key)`.
- `usage_points_by_run (workspace_id, environment_id, run_ref)`.
- `usage_points_by_session (workspace_id, environment_id, session_ref)`.
- `usage_points_by_time (workspace_id, environment_id, window_end)`.
- `usage_points_by_person (workspace_id, user_id, window_end)`.

Dedupe:

- **delta:** `point_key = sha256("delta\n" + series + "\n" + start_ns + "\n" + end_ns)`, inserted with `ON CONFLICT DO NOTHING`. A re-sent export adds nothing.
- **cumulative:** `point_key = sha256("cumulative\n" + series + "\n" + start_ns)`, with `ON CONFLICT DO UPDATE SET tokens/cost_usd/window_end = EXCLUDED.* WHERE EXCLUDED.window_end > usage_points.window_end`. One row per series and start time holds the total since that start. A process restart is a new start time, so a new row.
- **event (log):** `point_key = sha256("event\n" + source + "\n" + session_ref + "\n" + request_id + "\n" + measure)`, with `ON CONFLICT DO NOTHING`. `request_id` is hashed into the key and never stored.
- `series` = metric name + sorted kept attributes (model, type, query_source, agent.name, session.id) + resource `service.name`.

**Counting rule, so nothing is counted twice.** It lives only in `apps/web/src/server/modules/usage/effective.ts` (`effectiveUsage()` SQL CTE). For a session that has any `signal = 'log'` rows, only its log rows count. Otherwise its metric rows count. M2, M3 and M6 must call this helper and never sum `usage_points` themselves.

**Retention.** `RUN_DAYS` in `server/maintenance/retention.ts` is exported. `usage_points` older than `RUN_DAYS` by `window_end` go, and so do `run_sessions` by `last_seen_at`, in batches of `BATCH`. M1 adds both deletions as one new function, `expireUsage`.

**Runtime scope `telemetry:write`.**

- Appended to the `RuntimeScope` union and to `RUNTIME_SCOPES` in `runtime-scopes.ts`.
- Granted to every existing `installation_credentials` row by M1's migration, using the `DataPlaneScopes` pattern (reversible).
- Personal tokens use the existing `inventory:write` reporting scope. No new personal scope.

### M4

**`nodrail.runs` gains the stop columns:**

- `stopped_at timestamptz null`
- `stopped_by uuid null`, with FK `member("stopped_by")`
- `stop_reason text null`, limited to `length ≤ 500`
- `stopped_by_guard text null`, matching `keyPattern`
- Check `runs_stop`: `(stopped_at IS NULL) = (stop_reason IS NULL) AND (stopped_by IS NULL OR stopped_by_guard IS NULL)`
- Partial index `runs_stopped (workspace_id, environment_id) WHERE stopped_at IS NOT NULL`

**`nodrail.agents` gains `pause_reason text null`** (`length ≤ 500`). Check `agents_pause_reason`: `pause_reason IS NULL OR access_status = 'paused'`.

**The `reported_events_run_event` check is widened** to the full list below. M4 and M2 both use this SQL verbatim, so the result is the same whichever lands first:

```sql
ALTER TABLE nodrail.reported_events DROP CONSTRAINT reported_events_run_event;
ALTER TABLE nodrail.reported_events ADD CONSTRAINT reported_events_run_event CHECK (
  ("kind" = 'run.event') = ("run_event" IS NOT NULL AND "run" IS NOT NULL)
  AND ("run_event" IS NULL OR "run_event" IN ('step.started', 'step.finished', 'action',
    'connection.call', 'budget.reserved', 'budget.settled', 'budget.measured',
    'action.result', 'run.stopped', 'run.resumed'))) NOT VALID;
ALTER TABLE nodrail.reported_events VALIDATE CONSTRAINT reported_events_run_event;
```

The entity's `@Check("reported_events_run_event", …)` changes to the same text.

### M5

**`nodrail.active_sessions`** is the registry, kept by hook heartbeats.

| Column                                                  | Type             | Notes                                         |
| ------------------------------------------------------- | ---------------- | --------------------------------------------- |
| id                                                      | uuid pk          |                                               |
| workspace_id, environment_id, installation_id, agent_id | uuid             | FK installation                               |
| project_id                                              | uuid null        |                                               |
| user_id                                                 | uuid null        | installation's `enrollment_owner_id`          |
| session_ref                                             | text             | `^[0-9a-f]{32}$`                              |
| run_ref                                                 | text             |                                               |
| run_id                                                  | uuid null        |                                               |
| host                                                    | text             |                                               |
| started_at, last_seen_at                                | timestamptz      | `last_seen_at` is any heartbeat               |
| last_call_at                                            | timestamptz null | a PreToolUse heartbeat                        |
| lease_expires_at                                        | timestamptz      | `last_seen_at + ACTIVE_LEASE_SECONDS` (600)   |
| ended_at                                                | timestamptz null | SessionEnd, or lease expiry seen by the sweep |
| idle_flagged_at                                         | timestamptz null |                                               |

- Unique `active_sessions_once (workspace_id, installation_id, session_ref)`.
- Index `active_sessions_live (workspace_id, environment_id, project_id, lease_expires_at) WHERE ended_at IS NULL`.
- Index `active_sessions_by_run (workspace_id, run_ref)`.

**`nodrail.run_touches`** stores the paths a run touched, as digests only.

- Columns: `workspace_id`, `environment_id`, `project_id uuid null`, `run_ref text`, `run_id uuid null`, `path_digest text ^[0-9a-f]{64}$`, `first_at`, `last_at`, `touches int ≥ 1`.
- Unique `run_touches_once (workspace_id, environment_id, run_ref, path_digest)`.
- Index `run_touches_by_path (workspace_id, environment_id, project_id, path_digest)`.

**`nodrail.path_locks`** backs `exclusive_paths`.

- Columns: `workspace_id`, `environment_id`, `scope_key text` (the project id, or `environment`), `lock_key text` (the rule id, keyPattern), `run_ref text`, `run_id uuid null`, `session_ref text`, `acquired_at`, `expires_at`.
- Unique `path_locks_once (workspace_id, environment_id, scope_key, lock_key)`.
- A lock whose `expires_at` has passed is free and is taken over in the same statement: `INSERT … ON CONFLICT DO UPDATE … WHERE path_locks.expires_at < clock_timestamp() OR path_locks.run_ref = EXCLUDED.run_ref`.

**`nodrail.environments` gains `idle_after_seconds integer NOT NULL DEFAULT 1200`**, with check `BETWEEN 60 AND 86400`.

**`nodrail.budget_reservations` gains `expires_at timestamptz null`.**

- A reservation with `expires_at` counts while `state = 'reserved' AND expires_at > clock_timestamp()`.
- Heartbeats move it forward.
- The maintenance sweep settles expired ones as `released` / `runtime`.
- Only the `max_active_runs` reservations (one per run, through a `budget_leases` row with `call_key = 'run:<run_ref>'`) set it.
- The existing checks stay as they are.

### M2

**`nodrail.budget_windows`:**

- `across` widens to `('run', 'environment', 'person')`.
- New column `user_id uuid null`.
- The two checks are replaced to add `("across" = 'person') = ("user_id" IS NOT NULL)`, keeping every existing condition.
- Telemetry budgets keep no reservations. Their standing is computed from `effectiveUsage()` on each standing call, and the window row is locked `FOR SHARE` while it is read.

M2 also runs the `reported_events_run_event` SQL above in its own range. It is idempotent.

### M3

**`nodrail.pr_outcomes`:**

| Column                       | Type             | Notes                                                                           |
| ---------------------------- | ---------------- | ------------------------------------------------------------------------------- |
| id                           | uuid pk          |                                                                                 |
| workspace_id, environment_id | uuid             |                                                                                 |
| verifier_id                  | uuid             | FK `evidence_verifiers`                                                         |
| repository_id                | text             | GitHub numeric id                                                               |
| repository                   | text             | `owner/name`                                                                    |
| pr_number                    | integer          | > 0                                                                             |
| head_branch                  | text             | ≤ 200                                                                           |
| base_branch                  | text             | ≤ 200                                                                           |
| merge_sha                    | text             | `^[0-9a-f]{40}$`                                                                |
| merged_at                    | timestamptz      |                                                                                 |
| merged_unmodified            | boolean          |                                                                                 |
| reverted                     | boolean          |                                                                                 |
| reverted_at                  | timestamptz null |                                                                                 |
| lines_added, lines_removed   | integer          | ≥ 0                                                                             |
| churn_window_days            | integer          | 1..90, default 7                                                                |
| churned_lines                | integer null     | null until the window has passed                                                |
| run_key                      | text             | `<repository host/owner/name>/<head_branch>`, exactly as `runKey()` computes it |
| run_ref                      | text             | `sha256(run_key)[0:32]`                                                         |
| observed_at                  | timestamptz      |                                                                                 |
| received_at                  | timestamptz      |                                                                                 |

- Unique `pr_outcomes_once (workspace_id, environment_id, repository_id, pr_number)`. A later observation replaces the earlier one only when its `observed_at` is newer.
- Index `pr_outcomes_by_run (workspace_id, environment_id, run_ref)`.
- Index `pr_outcomes_by_time (workspace_id, environment_id, merged_at)`.

**`nodrail.evidence_verifiers` gains `accepts_outcomes boolean NOT NULL DEFAULT false`.** Outcomes are accepted only from a verifier an admin marked so. OIDC token single use reuses `evidence_token_uses`.

Retention: `pr_outcomes` older than `RUN_DAYS` by `merged_at`, as a new function `expireOutcomes`.

### M6

No new tables. M6 reads everything above.

## 3. Ingest, routes and scopes

Every new route is described in its milestone's own OpenAPI module, `apps/web/src/server/public-api/openapi/<m1-telemetry|m4-stops|m5-coordination|m2-spend|m3-outcomes|m6-dashboard>.ts`. Each module exports `<x>Operations`, which is spread into `entries` in `openapi/index.ts` with one import line and one spread line, appended after `...runtimeOperations,`. `tests/openapi.test.ts` must stay green.

### M1: OTLP metrics and logs

- **Routes:**
  - `POST /api/v1/otlp/v1/metrics` at `app/api/v1/otlp/v1/metrics/route.ts`.
  - `POST /api/v1/otlp/v1/logs` at `app/api/v1/otlp/v1/logs/route.ts`.
  - Both accept `application/json` and `application/x-protobuf`, with the `MAX_OTLP_BODY_BYTES` limit, and answer with the partial-success shape of their signal:
    - metrics, JSON: `{ partialSuccess: { rejectedDataPoints, errorMessage } }`
    - logs, JSON: `{ partialSuccess: { rejectedLogRecords, errorMessage } }`
    - protobuf: field 1 is the varint count and field 2 the message, both inside field 1 of the response.
  - The protobuf encoder in `traces/route.ts` moves to `apps/web/src/server/http/otlp-answer.ts` (`exportAnswer(rejected, protobuf, message)`), and all three routes use it. M1 owns this move.
- **Auth:** `Authorization: Bearer ndr_…` runs `withRuntime(token, "telemetry:write", …)`. Workspace, environment, installation, agent, project and person all come from the credential, and resource attributes are ignored. `Bearer ndp_…` runs `withPersonalToken({ scope: "inventory:write", access: "write" })`, and then:
  - The person comes from the token.
  - The environment comes from the resource attribute `nodrail.environment` (slug), or the default environment.
  - The project comes from `nodrail.project.id`.
  - Any other prefix is `UNAUTHENTICATED`.
  - The shared dispatch helper is `apps/web/src/server/http/telemetry-auth.ts`.
- **Decoders:** `packages/sdk/src/otlp-metrics-decode.ts` (`decodeMetrics(body, contentType)`) and `packages/sdk/src/otlp-logs-decode.ts` (`decodeLogs(body, contentType)`).
  - Both read `fields`, `readVarint`, `readFixed`, the key-value and any-value readers, which M1 exports from `otlp-decode.ts` without changing their behaviour.
  - Metrics read sum and gauge data points: `as_double` (fixed64, the IEEE-754 bits), `as_int`, `start_time_unix_nano`, `time_unix_nano`, attributes and `aggregation_temporality` (1 = delta, 2 = cumulative).
  - Logs read `time_unix_nano`, `observed_time_unix_nano`, `body` as a string and attributes, with double values included.
  - Both are exported from `@nodrail/sdk` and `@nodrail/sdk/otlp`, wherever `decodeSpans` is.
- **Allowlist** (`apps/web/src/server/modules/usage/allowlist.ts`). Everything else is dropped silently, and dropped points are not counted as rejected. Only points that match the allowlist but are malformed count as rejected.

  | Signal | Name                                                     | Kept attributes → columns                                                                                                                                                                                                                                             |
  | ------ | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | metric | `claude_code.cost.usage`                                 | `model`, `query_source`→agent_scope, `agent.name`, `session.id`→session_ref; value → cost_usd                                                                                                                                                                         |
  | metric | `claude_code.token.usage`                                | same, plus `type`→token_type; value → tokens                                                                                                                                                                                                                          |
  | log    | `claude_code.api_request` (`event.name` = `api_request`) | `model`, `cost_usd`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_creation_tokens`, `duration_ms` (kept only in the point's `series`, not stored), `query_source`, `agent_id` present → subagent, `agent.name`, `request_id` (key only), `session.id` |
  | log    | `codex.sse_event` with `event.kind = response.completed` | `model`, `input_token_count` minus `cached_token_count` → input, `cached_token_count` → cacheRead, `output_token_count` → output, `conversation.id` → session_ref. No cost (Codex exports none).                                                                      |
  - Never read or stored: `prompt`, `prompt_text`, `response`, `tool_input`, `tool_parameters`, `error`, `body`, `user.email`, `user.account_uuid`, `user.account_id`, `user.id`, `organization.id`, `terminal.type`, `host.*`, `vcs.*`.
  - For events, `query_source` main means `repl_main_thread` or no `agent_id`. A present `agent_id` means `subagent`, and `compact` or anything else means `auxiliary`.
  - The fixtures come from the docs: `https://code.claude.com/docs/en/monitoring-usage` (metric, event and attribute names, delta by default, `otelHeadersHelper`, 29-minute helper refresh) and the Codex config docs (`[otel]` section). They go in `apps/web/tests/fixtures/otlp/`.

- **Limits** live in `apps/web/src/contracts/v1/telemetry.ts`:
  - `MAX_USAGE_POINTS_PER_EXPORT = 5000`; an export with more is `INVALID_INPUT`.
  - The model length limit.
  - Telemetry does not count as billable actions; `countCall` rate limiting applies as it does to any runtime call.
- **The access check** (`GET /api/v1/runtime/access`) gains two optional query parameters, added by M1 on both sides (`packages/sdk/src/hook-access.ts` sends them, the route parses them):
  - `run`: the raw run key, up to 200 characters, from `runKey(cwd, session, env, { pin: false })`.
  - `session`: the `session_ref`.

  When both are present, the route calls `noteSession(context, { run, session })` from `server/modules/usage/sessions.ts`. That upserts `run_sessions` and sets `usage_points.run_ref` for that session where it is still null.

- **Reporting** (local runs): `runEventAttributes` gains the optional attribute `"nodrail.session": z.string().regex(/^[0-9a-f]{32}$/).optional()`. M1 appends it after `nodrail.receipt.contract`. Ingest calls `noteSession` for it.
- **Reads:**
  - `GET /api/v1/runs/{id}/usage` returns `RunUsageDto`.
  - `GET /api/v1/reported/runs` and `GET /api/v1/runs` items gain `usage: RunUsageDto | null`.
  - `GET /api/v1/insights/spend?environment=&range=24h|7d|30d|90d&by=model|person|project|agent` returns `SpendBreakdownDto`. (`90d` was added by M1 so Insights' 90-day window reads spend over the same days.) "Repo" in the console means the enrolled project.

### M4: stop, resume and pause reason

- **Management API** (scope `agents:manage`, write, CSRF as the other PATCH routes):
  - `PATCH /api/v1/runs/{id}/stop` with body `runStopBody = { reason: string 1..500 }` returns `RunStopDto`.
  - `PATCH /api/v1/runs/{id}/resume` with body `{}` returns `RunSummaryDto`.
  - The segment is the existing `[id]`; Next needs one name per level.
  - Audit events `run.stopped` and `run.resumed` carry `{ run, reason }`.
- **Agent pause:** `agentAccessBody` becomes `{ status, reason?: string 1..500 }`. The reason is stored in `agents.pause_reason`, cleared on resume, and audited in the existing `agent.paused` event's details. The access route's `reason` becomes `Access for <agent> is paused: <pause_reason>`.
- **The access check answers `run_stopped`.** Using M1's `run` parameter, the route answers `run_stopped: { at, reason, by: "person" | "guard", guard?: string } | null`. The hook then denies with `Nodrail: run <key> was stopped (<by>): <reason>. A person can resume it in the console or with nodrail resume.`
- **A guard stop on the host** (`then: stop_run`), in connected mode: `POST /api/v1/runtime/runs/stop` with scope `decisions:write` and body `{ run, guard, reason }`. The reason is the guard's generated reason, and no tool input goes in it. It sets `stopped_by_guard`. No new runtime scope.
- **Reporting attributes:** `nodrail.input_sha256` (`^sha256:[0-9a-f]{64}$`) on `action`; `nodrail.execution` on `action.result`, reusing the existing attribute; `nodrail.stop.by` (`person|guard`) and `nodrail.stop.guard` on `run.stopped`/`run.resumed`. A local stop's reason text is never reported.

### M5: active runs, caps and overlaps

- **Heartbeats:** every access check that carries `run` and `session` calls `heartbeat(context, { run, session, event })` from `server/modules/coordination/heartbeat.ts`.
  - M5 adds the optional query parameter `event` = `SessionStart | PreToolUse | SubagentStart | SessionEnd`.
  - `SessionEnd` sets `ended_at`.
- **Admission** for `max_active_runs`: on `SessionStart` or the first call of a run, the same access check reserves one slot per run on window `active-runs:<scope_key>`, with `expires_at` = the lease. It answers `run_limit: { id, max, active } | null`, and the hook denies with `Nodrail: run limit <id>: <active> of <max> runs are active in <project|environment>. Wait for one to finish or end an idle session, then retry.`
- **`POST /api/v1/runtime/touches`**, scope `decisions:write`:
  - Body: `{ run, session, paths: string[] (≤ 50 path digests), locks: string[] (≤ 20 exclusive_paths rule ids the hook matched locally) }`.
  - Answer: `{ locks: [{ id, state: "granted" | "held", holder_run: string | null }] }`, where `holder_run` is the holding run's key.
  - The hook sends it on Edit, Write, MultiEdit, NotebookEdit and Codex `apply_patch` (paths from `*** Add/Update/Delete File:` lines). A 3 s timeout or failure with `locks` non-empty denies, as with access. With no locks, a failure is ignored: overlaps are reporting only.
- **Reads:**
  - `GET /api/v1/runs/active?environment=&project=` returns `ActiveRunsDto`.
  - Run summaries gain `active: RunActivityDto | null`.
- **Idle:** `PATCH /api/v1/environments/{slug}` accepts `idleAfterSeconds` (scope `workspace:settings`).
  - The sweep `flagIdleSessions` in `server/maintenance/coordination.ts` runs from the same maintenance entry as retention and sets `idle_flagged_at` when `now - coalesce(last_call_at, started_at) > idle_after_seconds`.
  - The sweep also ends expired leases and releases their reservations.
  - **Hook point for M1 spend:** the function takes an optional `spendSince(sessionRef, since)` and does not flag a session that is still spending tokens. M5 ships it as `() => 0`, and M6 wires `effectiveUsage`.

### M2: telemetry budgets

- `GET /api/v1/runtime/budgets/standing?run_ref=&session=&model=` (scope `budgets:reserve`; `model` is the declared model of a subagent being started) answers `TelemetryStandingDto`. As built, M2 sends `run_ref` (the run key's hash) instead of the raw `run` key first planned here, so the key never lands in a URL that access logs keep; the server finds the connected run by `runs.key_ref`:

  ```
  { budgets: [{ id, name, unit: "usd_cents" | "tokens", used, limit, state: "ok" | "lever" | "exhausted", window: { per, across, endsAt | null }, measuredThrough: string | null, lever?: { model, atPercent } }] }
  ```

- The hook asks it only when the policy has telemetry budgets. As built, this is not a `hookBudgetAuthority(...).standing()` method in `hook-budgets.ts` (`hookBudgetAuthority` answers one numeric reservation and stays unchanged) but M2's own module `packages/sdk/src/hook-budget-standing.ts`, with the exports `telemetryRefusal(stdin, options, { target, env })` (why the work an event starts is denied, or null), `startNotice(stdin, refusal)` (what a SessionStart/SubagentStart is told) and `declaredModel(event, env)`; `hook-evaluate.ts` calls them. Lever globs are matched with `leverMatches()` in `telemetry-budget.ts`, which resolves Claude Code's aliases (`opus` → `claude-opus-*`), on both the hook and the server.
- `nodrail apply` adds the policy hook to Claude Code's `SessionStart` when the policy has telemetry budgets (`DesiredSettings.start`, merged with `withOurs` next to `observe`). M5's `want.session` also puts the policy hook on `SessionStart` for connected projects; when both land, keep one policy hook group on `SessionStart` (`start` only matters where `session` is null).
- **When the hook asks:**
  - On `SessionStart` and `SubagentStart`.
  - On `PreToolUse` at most once per call key. It reuses the answer for 10 s per run (cached in memory per hook process only; never on disk).
  - On the Agent/Task tool with the declared model. That model is `tool_input.model`, else the `model` frontmatter of `.claude/agents/<subagent_type>.md`, read locally. `inherit` or nothing never matches a lever.
- **Deny reasons:**
  - Exhausted: `Nodrail: budget <id> used $20.13 of $20.00 this run (measured by telemetry, about a minute behind). Further work in this run is denied.`
  - A lever: `Nodrail: budget <id> is past 50 %: subagents on claude-opus-* are denied; start it on another model.`
- **Fix in `apps/web/src/contracts/v1/reporting.ts`:** the `"nodrail.run.event"` line becomes exactly this (M4 makes the identical edit):

  ```ts
    "nodrail.run.event": z.enum(["step.started", "step.finished", "action", "connection.call", "budget.reserved", "budget.settled", "budget.measured", "action.result", "run.stopped", "run.resumed"]),
  ```

  M2 adds the budget span attributes: `nodrail.budget` (key), `nodrail.amount` (amount), `nodrail.unit`, `nodrail.state` (`consumed|released|unknown`), `nodrail.call` (`sha256(budget key)[0:32]`, never the raw tool_use_id) and `nodrail.measured.path`. `packages/sdk/src/reporting-spans.ts` emits them.

- **Reads:** `BudgetStatusDto` gains `telemetry: TelemetryBudgetStandingDto[]`, which `GET /api/v1/budgets` returns.

### M3: PR outcomes

- **`POST /api/v1/outcomes`** takes OIDC only, like `POST /api/v1/evidence`.
  - The verifier must have `accepts_outcomes`, the repository id, the workspace and environment allowed, and a single-use `jti`.
  - Body `prOutcomeInput`: `{ workspace, environment, repository_id, repository, outcomes: [{ pr_number, head_branch, base_branch, merge_sha, merged_at, merged_unmodified, reverted, reverted_at, lines_added, lines_removed, churn_window_days, churned_lines, observed_at }] (≤ 100) }`.
  - Answers `{ stored: number, ignored: number }`.
- **Reads** (scope `read`):
  - `GET /api/v1/outcomes?environment=&range=` returns `PrOutcomeListDto`.
  - `GET /api/v1/insights/outcomes?environment=&range=&by=agent|person|project|model` returns `OutcomeInsightsDto`.
  - Run summaries gain `outcome: PrOutcomeDto | null`, joined by `run_ref`.
  - Cost comes from `effectiveUsage()` by `run_ref`.
- **Verifier toggle:** `PATCH /api/v1/verifiers/{id}` accepts `acceptsOutcomes` (admin).

### M6: overview and reads

- `GET /api/v1/overview/dashboard?environment=` returns `OverviewDashboardDto`: spend today, cost per surviving PR (30 d), active runs, stuck runs (idle-flagged or with a loop-guard deny in the last hour), stopped runs and conflicts.
- `GET /api/v1/runs/{id}/overview` returns `RunOverviewDto`, everything one run page shows.

## 4. Rules language: engine level 6, document version 5

`ENGINE_VERSION` becomes 6. The milestones that add syntax (M4, M5, M2) make this identical edit in `packages/sdk/src/rules-file.ts`, so git merges it cleanly:

```ts
/**
 * 2 adds `op: contains` with a list; 3 adds gates and budgets (document
 * version 2); 4 adds declared contracts: a `contracts` entry and gate
 * requirements with `where`, `authority` and `subject` (document version 3).
 * 5 adds numeric budgets and evidence (document version 4); 6 adds loop
 * guards, run limits, path locks and telemetry budgets (document version 5).
 * Engines up to 3 refuse a file that asks for 4, so a contract is never
 * read with its checks ignored.
 */
export const ENGINE_VERSION = 6;
```

`COORDINATED_DOCUMENT_VERSION = 5 as const` lives in `packages/sdk/src/coordinated-document.ts`. Version 5 is version 4 plus four arrays: `guards`, `run_limits`, `path_locks`, and `limits` widened to include telemetry budgets. The file has this exact skeleton, and each milestone fills only its own marked lines:

```ts
import { z } from "zod";
import { documentV4Shape } from "./policy-schema.ts";
// M4
import { loopGuard } from "./loop-guard.ts";
// M5
import { pathLock, runLimit } from "./coordination-rules.ts";
// M2
import { anyLimit } from "./telemetry-budget.ts";

export const COORDINATED_DOCUMENT_VERSION = 5 as const;
export const documentV5 = z
  .object({
    ...documentV4Shape,
    version: z.literal(COORDINATED_DOCUMENT_VERSION),
    // M4
    guards: z.array(loopGuard).max(50),
    // M5
    run_limits: z.array(runLimit).max(20),
    path_locks: z.array(pathLock).max(20),
    // M2
    limits: z.array(anyLimit).max(50),
  })
  .strict();
```

Rules for this skeleton:

- A milestone that lands before another leaves the other's lines out.
- On integration, merge conflicts here are resolved by keeping every milestone's lines.
- `documentV4Shape` (the v4 object's shape) is exported from `policy-schema.ts`, which holds the version 1–4 schemas, and re-exported from `policies.ts` (`export * from "./policy-schema.ts"`). `coordinated-document.ts` imports it from `./policy-schema.ts`, never from `./policies.ts`: `policies.ts` imports `documentV5` for the union, so importing back from it is a cycle that leaves the shape undefined when the schema is built. M4 landed first and made this split, added `documentV5` to the `policyDocument` union, and added the accessors `guardsOf`, `runLimitsOf` and `pathLocksOf` in `document-kinds.ts` (each returns `[]` below version 5). `runLimitsOf` and `pathLocksOf` return `never[]` until M5 gives them its types and reads `run_limits` and `path_locks`.
- `compile.ts` emits version 5 only when a file uses level-6 syntax. Otherwise output is unchanged, byte for byte.
- An older engine refuses a version 5 document and never ignores it.

### M4: loop guard

```yaml
- required_engine_version: 6
- guard: Same call again and again
  id: no-repeats
  repeats: 5 # allows 5 identical calls in a row, denies the 6th
  tool: shell # optional; with operation, as rules match
  step_agent: dev # optional
  then: stop_run # optional; default deny
- guard: Failing call breaker
  id: breaker
  failures: 3 # after 3 identical failures in a row, the next identical call is denied
```

- Exactly one of `repeats` or `failures`, an integer from 2 to 100. `id`, `title`, `desc` and `enabled` work as they do for rules.
- Compiled form: `{ id, name, kind: "repeats" | "failures", count, tool: string | null, operation: string | null, agent: string | null, then: "deny" | "stop_run" }`.
- **"Identical"** means the same `tool`, `operation` and `input_sha256`. **"In a row"** means consecutive `action` entries of the same step agent (`main` outside steps); other agents' entries do not break a streak. Denied attempts count too, so repeating the denied call keeps it denied.
- **The breaker:** the streak is the run of consecutive identical `action.result` entries with `execution: "failed"`. Any recorded action with a different triple by that agent, or a success, closes the breaker.
- The guard is evaluated by the engine (`simulate`, pure, from the history passed in), so `decideAndRecord` sees it under the run lock.
- Watch mode reports `would_deny` and never stops a run.
- Reason: `Nodrail: guard no-repeats: shell ran with the same input 5 times in a row (limit 5). Change the approach or the input, then retry.`
- `then: stop_run` also records `run.stopped` (`by: "guard"`). Connected, it calls `POST /api/v1/runtime/runs/stop`.
- Conformance cases go in the new `packages/sdk/tests/fixtures/conformance-guards.json`, read by a new `packages/sdk/tests/loop-guard.test.ts`.

### M5: run limits and path locks

```yaml
- run_limit: Two runs at a time
  id: two-runs
  max_active_runs: 2
  across: project # project | environment
- path_lock: Migrations one run at a time
  id: migrations
  exclusive_paths: ["apps/web/src/server/db/migrations/**"]
```

- Compiled: `run_limits: [{ id, name, max, across }]` and `path_locks: [{ id, name, globs }]`.
- Globs use the existing `data-globs.ts` matching over repo-relative POSIX paths, matched locally; only rule ids and digests are sent.
- Both need a control-plane connection. The local hook denies every call they cover with `run limits and path locks are enforced only on a control-plane-managed connection`, and `nodrail plan` fails their activation, exactly as `across: environment` budgets do today.

### M2: telemetry budgets and the model lever

```yaml
- budget: Run spend
  id: run-spend
  spend: { source: telemetry } # USD, in cents
  unit: usd_cents
  limit: 2000
  per: run
  across: run # run | environment | person
  models:
    - { model: "claude-opus-*", deny_subagents_at_percent: 50 }
- budget: Opus output per person per day
  id: opus-output
  tokens: { source: telemetry, types: [output], model: "claude-opus-*" }
  limit: 2000000
  per: day
  timezone: Europe/Madrid
  across: person
```

- **Measures**, in `packages/sdk/src/telemetry-budget.ts`:
  - `{ kind: "spend", model: string | null }`, unit `usd_cents`.
  - `{ kind: "telemetry_tokens", types: TokenType[] (default all four), model: string | null }`, unit `tokens`.
- **Labels:** source `telemetry`, label `measured-spend`, shown as **"Measured spend · stops further work"**, added to `BUDGET_LABELS`.
- `per` is `run` or `day`, and `step` is refused. `across` is `run`, `environment` or `person`.
- `anyLimit = numericBudget | telemetryBudget`.
- The `compile-runs.ts` ban on agent-reported `usd` stays word for word. USD is allowed only with `source: telemetry`.
- Telemetry budgets need a control-plane connection. Local: the hook denies the calls they cover and plan fails activation.
- The `models` lever: once `used ≥ limit × percent / 100`, starting a subagent (Agent/Task, SubagentStart) whose declared model matches the glob is denied. Main-agent calls are not affected until the budget is exhausted.

## 5. CLI commands, ledger and setup

### Ledger events (`packages/sdk/src/runs.ts` `runEvent` union, owned by M4)

- `action` gains `input_sha256: digest.optional()`, set in `run-calls.ts` `actionEntry` from `callDigest(action)`: the described call (tool, operation, resource, params), not the raw `tool_input`, whose host wording (a Claude Code Bash `description`, `timeout`) varies per call.
- New `{ type: "action.result", step, agent, at, key: budgetKey, input_sha256: digest.optional(), execution: "succeeded" | "failed" }`. `settleCall` writes it: PostToolUse → succeeded, PostToolUseFailure → failed. Codex and Copilot write it where their outcome event says which.
- New `{ type: "run.stopped", at, by: "person" | "guard", guard: key.optional(), reason: string 1..500 }`.
- New `{ type: "run.resumed", at, by: "person" }`.
- `decideAndRecord` denies while the latest of `run.stopped`/`run.resumed` is `run.stopped`. The check sits before the rules, so even an allow rule can't pass a stopped run.

### Commands (`packages/cli`, each in its own `src/commands/<name>.ts`, one entry appended to the command table in `src/cli.ts`)

- **`nodrail otel-headers <project folder>` (M1)** prints `{"Authorization":"Bearer <credential>"}` on stdout and nothing else.
  - With a connected project, the credential is the host `ndr_` credential from `readHostCredential`, bound by the folder's applied state.
  - With local reporting (`telemetry.traces.endpoint` ending in `/api/v1/otlp/v1/traces` with `bearer`), it is the resolved `ndp_` token.
  - With neither, it exits 1 with a one-line reason.
  - It is never refused by the setup guard (Claude Code runs it, not an agent tool), and it never writes files.
- **`nodrail stop [run] --reason <text>` / `nodrail resume [run]` (M4)** work on the local ledger only. They write `run.stopped`/`run.resumed` under `withRunLock`. With no `run`, they use the run of the current folder and branch (`runKey` with no session; `--run` is required when that is null).
  - The setup guard refuses them to agents, as it does every `nodrail` command.
  - Connected runs are stopped in the console or through `PATCH /api/v1/runs/{id}/stop`. The CLI says so and does nothing else when the folder is connected.
- **`nodrail outcome submit --workspace <id> -e <env> [--churn-days 7] [--since 30d]` (M3)** runs in GitHub Actions with `id-token: write`. `--workspace` is the workspace's id, as for `nodrail evidence submit`: the body's `workspace` is a UUID and the OIDC audience names it. It:
  - Lists the merge commits on the default branch since `--since` with git.
  - Maps each to its PR number, head branch and head sha by listing the PRs closed into the branch (`GET /repos/{repo}/pulls?state=closed&base=…&sort=updated`, 100 a page), and only for a commit that merged none of them through `GET /repos/{repo}/commits/{sha}/pulls`, using `GITHUB_TOKEN` (read-only metadata). PRs from forks are left out.
  - Computes the counts with git only:
    - `merged_unmodified` = `git merge-tree --write-tree <first parent> <PR head>` equals the merge commit's tree.
    - `reverted` = a later default-branch commit with `This reverts commit <merge sha or a PR commit>`.
    - `lines_added`/`lines_removed` = numstat of the first parent against the merge.
    - `churned_lines` = the PR's added lines no longer attributed to PR commits by `git blame` at `merged_at + churn days`, null until then.
  - Submits with the job's OIDC token.
  - Ships the example `packages/cli/examples/workflows/nodrail-outcomes.yml` (on `push` to the default branch and `schedule: daily`) and `packages/cli/docs/outcomes.md`.

### Setup (M1, `nodrail apply` / `plan` / `destroy`)

- For Claude Code, `.claude/settings.json` gains `env` entries through `mergeEntries(value, "env", ours?.env ?? [], want.telemetry.env)`, and `otelHeadersHelper` is set to `<launchShell> otel-headers <root>`.
- `HostState["settings"]` gains `env: string[]` (names nodrail set) and `otelHeadersHelper: string | null` (the value it set). `destroy` takes out exactly those entries, and a helper the person changed stays.
- Superseded after live testing: Claude Code ignores the exporter switches in a repository's settings. They now go, opt-in, in the person's Claude Code user settings, with a helper that finds the project from its working folder; the project keeps only `OTEL_RESOURCE_ATTRIBUTES`. See `packages/cli/docs/telemetry.md`.
- Values written:
  - `CLAUDE_CODE_ENABLE_TELEMETRY=1`
  - `OTEL_METRICS_EXPORTER=otlp`
  - `OTEL_LOGS_EXPORTER=otlp`
  - `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`
  - `OTEL_EXPORTER_OTLP_ENDPOINT=<origin>/api/v1/otlp`
  - `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta`
  - `OTEL_METRICS_INCLUDE_SESSION_ID=true`
  - `OTEL_RESOURCE_ATTRIBUTES=nodrail.project.id=<uuid>,nodrail.environment=<slug>`
  - `OTEL_LOG_USER_PROMPTS=0`
  - `OTEL_LOG_TOOL_DETAILS=0`
  - `OTEL_LOG_TOOL_CONTENT=0`
  - `OTEL_LOG_ASSISTANT_RESPONSES=0`
  - `OTEL_LOG_RAW_API_BODIES=0`
- `apply` reports a conflict, and never overwrites, when the person's settings set any of those five `OTEL_LOG_*` to another value.
- No secret goes in any file. The run key is not a resource attribute, because it changes per session. Runs are joined by `session_ref` through `run_sessions`.
- Telemetry is on when the project is connected or reports locally to a Nodrail origin. `nodrail.yaml` `telemetry.agent_usage: false` (a new optional boolean, default true) turns it off.
- **Codex:** not set up. Its `[otel]` exporter takes only static headers, so the credential would have to be written into `.codex/config.toml`. `plan` says `Codex usage telemetry: not set up (its exporter needs a static credential in a file)`. The server still accepts `codex.sse_event` from a person's own config.
- **Copilot:** documented as not yet.
- `plan` lists the settings change as one step: `agent usage telemetry → <origin> (metrics, logs; no prompts or tool content)`.

M5 adds the policy hook on `SessionStart` and `SessionEnd` for connected projects: a new `want.session` group in `claude-code.ts`'s `DesiredSettings`, merged in `ourHooks` with `withOurs`.

## 6. DTOs (in `apps/web/src/contracts/v1/`; new files unless stated)

- **M1, `usage.ts`:**
  - `TokenCountsDto = { input: number; output: number; cacheRead: number; cacheCreation: number }`
  - `UsageByModelDto = { model: string | null; costUsd: string | null; tokens: TokenCountsDto }`
  - `RunUsageDto = { source: "telemetry"; costUsd: string | null; tokens: TokenCountsDto; byModel: UsageByModelDto[]; byScope: { main: TokenCountsDto; subagent: TokenCountsDto; auxiliary: TokenCountsDto }; measuredThrough: string | null }`
  - `SpendBreakdownDto = { range; by; rows: { key: string; label: string; costUsd: string | null; tokens: TokenCountsDto }[] }`
  - USD travels as a decimal string.
  - Labels: `MEASURED_USAGE_LABEL = "Measured · agent telemetry"` and `REPORTED_USAGE_LABEL = "Agent-reported"`.
- **M4, `stops.ts`:** `RunStopDto = { at: string; by: { kind: "person"; name: string } | { kind: "guard"; guard: string }; reason: string }`.
- **M5, `coordination.ts`:**
  - `RunActivityDto = { sessions: number; lastCallAt: string | null; idle: boolean; leaseExpiresAt: string }`
  - `ActiveRunDto = { run: string; runId: string | null; project: string | null; person: string | null; activity: RunActivityDto; overlaps: number }`
  - `RunConflictDto = { runs: [string, string]; paths: number }`
  - `ActiveRunsDto = { runs: ActiveRunDto[]; conflicts: RunConflictDto[]; mergeOrder: string[] }`
  - Merge order: fewest overlaps first, then the oldest `started_at`.
- **M2, `telemetry-budgets.ts`:** `TelemetryBudgetStandingDto` (as in section 3) and `TelemetryStandingDto`.
- **M3, `outcomes.ts`:**
  - `PrOutcomeDto = { repository; prNumber; headBranch; mergedAt; mergedUnmodified; reverted; churnedLines: number | null; linesAdded; costUsd: string | null; survived: boolean }`, where `survived` = merged and not reverted and churn ≤ 50 % of the lines added.
  - `PrOutcomeListDto`
  - `OutcomeInsightsDto = { by; totals; truncated: boolean; rows: { key; label; runs; mergeRate: number | null; merged; mergedUnmodified; reverted; surviving; churnRate; costPerMergedUsd: string | null; costPerSurvivingUsd: string | null }[] }`, where `totals` is a row's figures over every PR and run once, and `mergeRate` is the share of runs with measured usage in the window (off a repository's base branch) whose branch had a PR merged in it.
- **M6, `dashboard.ts`:** `OverviewDashboardDto` and `RunOverviewDto = RunSummaryDto & { usage; stop; active; outcome; budgets: TelemetryBudgetStandingDto[]; guards: { id; kind; at }[]; overlaps: RunConflictDto[] }`.
- **Shared, `runs.ts` `RunSummaryDto`:** fields are appended after `status`, in milestone order: `usage: RunUsageDto | null` (M1), `stop: RunStopDto | null` (M4), `active: RunActivityDto | null` (M5), `outcome: PrOutcomeDto | null` (M3). `LocalRunDto` gains `usage` (M1) and `stop` (M4) the same way.

## 7. File ownership

Owned means only that milestone changes the file or creates it. Anything not listed is owned by nobody: change it only if the feature requires it, and say so in the report.

| Milestone | Owns (creates or changes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1        | `packages/sdk/src/otlp-{metrics,logs}-decode.ts`, `otlp-decode.ts` (exports only), `session-ref.ts`; `apps/web/src/app/api/v1/otlp/v1/{metrics,logs}/route.ts`, `traces/route.ts` (encoder move), `server/http/{otlp-answer,telemetry-auth}.ts`; `server/modules/usage/**`; `server/db/usage-point-entities.ts`; `contracts/v1/{usage,telemetry}.ts`; `app/api/v1/runs/[id]/usage`, `app/api/v1/insights/spend`; `features/usage/**`; `packages/cli/src/commands/otel-headers.ts`, `src/setup/claude-settings.ts`, `src/setup/state.ts`; `packages/sdk/src/telemetry-schema.ts`; `server/maintenance/retention.ts` (export `RUN_DAYS`, `expireUsage`) |
| M4        | `packages/sdk/src/{loop-guard,run-stop}.ts`, `runs.ts` (ledger union), `run-hook.ts` (`actionEntry`, `settleCall`, stop check), `simulator.ts` (guards); `server/modules/stops/**`; `server/db/run-entities.ts` (stop columns); `contracts/v1/stops.ts`; `app/api/v1/runs/[id]/{stop,resume}`, `app/api/v1/runtime/runs/stop`; `server/modules/agents` pause reason, `contracts/v1/management.ts` `agentAccessBody`; `packages/cli/src/commands/{stop,resume}.ts`; `features/stops/**`                                                                                                                                                                |
| M5        | `packages/sdk/src/{coordination-rules,hook-touches}.ts`; `server/modules/coordination/**`, `server/maintenance/coordination.ts`; `server/db/coordination-entities.ts`; `contracts/v1/coordination.ts`; `app/api/v1/runtime/touches`, `app/api/v1/runs/active`; `features/live/**`; `packages/cli/src/setup/claude-code.ts` (`want.session`)                                                                                                                                                                                                                                                                                                           |
| M2        | `packages/sdk/src/telemetry-budget.ts`, `hook-budgets.ts`, `budget-ledger.ts` (only where standing is read), `compile-runs.ts` (new measures; the ban stays); `server/modules/budgets/telemetry-*.ts`, `server/db/budget-entities.ts`; `app/api/v1/runtime/budgets/standing`; `contracts/v1/{telemetry-budgets,runtime-budgets,budgets}.ts`; `features/policies` budgets pages                                                                                                                                                                                                                                                                        |
| M3        | `server/modules/outcomes/**`, `server/db/outcome-entities.ts`, `evidence-entities.ts` (`accepts_outcomes`); `contracts/v1/outcomes.ts`; `app/api/v1/outcomes`, `app/api/v1/insights/outcomes`, `app/api/v1/verifiers/[id]` (toggle); `packages/cli/src/commands/outcome.ts`, `packages/cli/src/outcomes/**` (git computations), examples and docs; `features/outcomes/**`                                                                                                                                                                                                                                                                             |
| M6        | `server/modules/dashboard/**`, `contracts/v1/dashboard.ts`, `app/api/v1/overview/dashboard`, `app/api/v1/runs/[id]/overview`; `features/overview/**`, the run page layout; `packages/cli/src/mcp/roadmap-tools.ts`; `packages/sdk/src/client` read methods                                                                                                                                                                                                                                                                                                                                                                                            |

### Shared files: append-only, at a fixed spot

- **`contracts/v1/reporting.ts`:** the `nodrail.run.event` line is the one fixed line in section 3, written by M4 and M2 identically. New attributes are appended at the end of `runEventAttributes`, in the order M1 (`nodrail.session`), M4, M2. `LocalRunDto` fields are appended at the end.
- **`server/modules/reporting/ingest.ts`:** each milestone puts its span-to-details mapping in `server/modules/reporting/details-<m4|m2>.ts` and adds one call line. M1 adds the `noteSession` call.
- **`app/api/v1/runtime/access/route.ts`:** the parameters `run` and `session` (M1) and `event` (M5) are parsed in the block after `call`. Each milestone calls one function from its own module after `readRuntimeBinding`, and spreads one optional key into the JSON answer:
  - M1 `noteSession`
  - M4 `runStop(context, run)` → `run_stopped`
  - M5 `heartbeat` and `admitRun` → `run_limit`
- **`packages/sdk/src/hook-access.ts`:** M1 adds `run` and `session` to `query`. Each milestone appends one optional field to `accessReply` (`run_stopped` M4, `run_limit` M5) and one branch building the refusal. A stopped run is checked first, then the run limit, then the agent pause.
- **`packages/sdk/src/hook-evaluate.ts`:** each milestone adds one call to its own module. The checks run in this order, and the first denial wins:
  1. Stopped run (M4)
  2. Run limit (M5)
  3. Telemetry standing (M2)
  4. Engine decision with loop guards (M4, inside `decideAndRecord`)
  5. Path locks (M5, after the rules allow)
- **`packages/sdk/src/run-hook.ts`:** only M4 changes `actionEntry`/`settleCall`/`decideAndRecord`. M5 and M2 work through `hook-evaluate.ts`, not here.
- **`packages/sdk/src/policies.ts`, `document-kinds.ts`, `rules-file.ts`, `coordinated-document.ts`:** as in section 4.
- **`server/db/options.ts`:** one import and one `...named(…)` line each.
- **`server/maintenance/retention.ts`:** M1 exports `RUN_DAYS`. M1 and M3 each add one function and one call line, and M5 adds its sweep in its own file.
- **`openapi/index.ts`:** one import and one spread each (section 3).
- **`packages/cli/src/cli.ts`:** one command-table entry each, appended. `packages/cli/docs/cli.md` gets one section each, appended.
- **Console navigation (`features/shell/navigation.ts`):** no new top-level section.
  - M5 adds a "Live" tab to Activity through `page-tabs`.
  - M1 and M3 add Insights panels as new components.
  - M2 extends the Policies → Budgets page.
  - Run pages get exactly one JSX line per milestone, placed after the timeline: `<RunUsagePanel/>` (M1), `<RunStopControl/>` (M4), `<RunActivityPanel/>` (M5), `<RunOutcomePanel/>` (M3).
  - M6 then replaces the layout with the unified run page.
  - Keep the design tokens, `features/*` component patterns and the accessibility tests. Every new component needs a component test.
- **`packages/cli/src/mcp/server.ts`:** only M6 adds tools, as one `registerRoadmapTools(server, options)` line. The tools are read-only (`annotations: readOnly`): `get_run_overview`, `get_spend`, `list_active_runs`, `list_pr_outcomes` and `get_dashboard`. A stop is exposed only as the `stop` field of run reads. There is no tool that stops, resumes or pauses.

## 8. Docs and changesets

- **M1:** `packages/cli/docs/telemetry.md` (new). Also `packages/sdk/docs/runs.md` § "Hooks that report elsewhere" (one paragraph) and `packages/cli/docs/compatibility.md` (Codex/Copilot rows).
- **M4:** `packages/sdk/docs/rules.md` § "Loop guards" (new) and `packages/sdk/docs/runs.md` § "Stopping a run" (new).
- **M5:** `packages/sdk/docs/rules.md` § "Run limits and path locks" (new).
- **M2:** `packages/cli/docs/budgets.md` § "Telemetry budgets" (new).
- **M3:** `packages/cli/docs/outcomes.md` (new).
- **M6:** `packages/cli/docs/mcp.md` (new tools).

Each milestone adds `.changeset/rm-<m>-<topic>.md`: `minor` for `@nodrail/sdk` and/or `@nodrail/cli` when it changes them. Server-only changes need none.

## 9. Testing

- **Backend tests** (`pnpm --filter @nodrail/web test:backend`) run with `NODRAIL_TEST_DATABASE=nodrail_rm_<m>` only. Each milestone covers:
  - RLS on every new table, including that another workspace sees nothing.
  - Migrations up and down.
  - `db:check` drift.
- **Package tests:** `pnpm --filter @nodrail/sdk test` and `pnpm --filter @nodrail/cli test`.
- **OTLP:** M1's tests decode protobuf and JSON fixtures for both temporalities. They check that delta re-sends and cumulative updates are kept once, and that forbidden attributes never reach a row (assert on the stored JSON).
- **OIDC:** M3 mints local OIDC test keys as the evidence tests do, and its outcome computations run against a scripted git repo with a merged, a reverted and a churned PR.
- **Not run by milestones:** Playwright e2e runs only in the final Verify stage, and no milestone starts dev servers on 3100/3201.
