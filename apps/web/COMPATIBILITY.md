# Server compatibility

Build both server images and the CLI, engine and agent plugins from the same
source revision. This checkout uses the `nodrail.com/v1alpha1` resource format
and the `/api/v1` control plane.

Before updating a fleet, verify that the intended host can publish or pull the
locked policy and report an allowed and a denied call to that server.

## Engine level 6 and the routes it needs

Rules files that use loop guards, run limits, path locks or telemetry budgets
ask for engine level 6 and compile to document version 5. Older engines and
hooks refuse such a policy instead of ignoring it. A connected hook at this
level also calls routes an older server doesn't have:

| Feature                     | Route the hook or CLI calls                                    |
| --------------------------- | -------------------------------------------------------------- |
| Agent usage telemetry       | `POST /api/v1/otlp/v1/metrics`, `POST /api/v1/otlp/v1/logs`    |
| A loop guard stopping a run | `POST /api/v1/runtime/runs/stop`                               |
| Run limits, stopped runs    | `GET /api/v1/runtime/access` with `run`, `session` and `event` |
| Path locks and overlaps     | `POST /api/v1/runtime/touches`                                 |
| A change that never ran     | `POST /api/v1/runtime/touches/release`                         |
| Telemetry budgets           | `GET /api/v1/runtime/budgets/standing`                         |
| PR outcomes from CI         | `POST /api/v1/outcomes`                                        |

Against a server without them, the hook can't tell where a telemetry budget
stands or whether a path lock is free, so it denies those calls with the
reason. A guard's stop the server refuses stays on the machine, where
`nodrail resume` lifts it. An older access check never answers a stopped
run or a full run limit, so neither holds until the server is upgraded, and
usage telemetry exports are refused, so runs show no measured cost. Upgrade
the server, and run its migrations, before applying a policy that uses level 6.

## Evidence pinned to a local producer

A project that declares `checks:` in nodrail.yaml locks a policy with a
`sources: { evidence: … }` entry, which pins each check's evidence to the
check runner (`runtime:check`). A rule file can declare one too. The entry
needs engine level 5 in its own file, and the compiled evidence contract
carries the pin as its runtime-observed producer's `id`.

- A server built before this revision compiles published rule files with an
  engine that doesn't know `sources`, so it refuses to publish such a
  policy. Upgrade the server before publishing a project that declares
  checks. No migration is needed: the pin isn't part of the evidence
  bindings the server stores, and Cloud never reads local evidence.
- An older hook refuses the whole policy instead of ignoring the entry,
  so update the CLI and the hook together.
- The hook, `nodrail evidence show` and the check runner read the work's
  revision with `git config --show-scope` and git's `GIT_CONFIG_*`
  variables, so they need git 2.31 or later
  on the machine. With an older git the revision is unknown, the reason
  says so, and revision-bound gates stay closed.

## Declared keys

A connected hook from this revision sends the values of the keys a project
declares `share: cloud` (`keys:` in nodrail.yaml): as `run.keys` with the run
of each decision and step, and as `key.<name>` in each access check. Nothing
is built in, so a project that declares no shared key sends none.

- A server that doesn't list `run.keys` in its capabilities (see "What the
  hook sends to an older server" below) gets decisions and steps without
  their keys, so the run is still recorded, without its keys. An older
  server ignores the access check's `key.<name>`. Upgrade the server, and
  run its migrations (`RunKeys`), for keys to count there.
- A run's local ledger gains `run.key` events. An older SDK or hook can't
  read such a ledger and blocks that run's calls: downgrading the hook
  blocks each run it already pinned a key in until the run is started
  again (`NODRAIL_RUN`) or its ledger file is removed.
- PR outcomes carry `keys` only from a `nodrail outcome submit` of this
  revision, which reads each head branch in CI with nodrail.yaml's shared
  keys. An older server refuses an outcome with `keys` (`INVALID_INPUT`):
  upgrade the server before the CLI in CI. An older CLI sends none, and a
  PR received without keys keeps none.

### From the built-in issue key

Earlier revisions of this line had one built-in issue key. It is removed
with no aliases:

- nodrail.yaml: `runs.issue_pattern` and `runs.issues` are refused; declare
  `keys: { issue: { from: [...], share: cloud } }` instead, and run
  `nodrail apply`. The hook no longer takes `--runs`, so update the CLI and
  the hook together.
- Policies: `across: issue` and `require_issue` are refused; write
  `across: key.issue` and `require_key`, with the key declared under
  `contracts: keys:`.
- The access check's `run_limit` answers `key` and `missing_key` for
  `issue` and `missing_issue`. A hook from before this revision can't read a
  policy with `across: key.<name>`, so it fails closed.
- Ingest: `run.issue` and `issue=` give way to `run.keys` and `key.issue=`;
  the span attribute `nodrail.issue` to `nodrail.key.issue`.
- Reads: `?issue=` and `by=issue` give way to `?key.issue=` and
  `by=key.issue`; `issue_key` in runs and PR outcomes to `keys`.
- A ledger with `run.issue` events no longer reads: start the run again or
  remove its ledger file.

The `RunKeys` migration adds `keys jsonb NOT NULL DEFAULT '{}'`, checked and
GIN-indexed, to `runs`, `active_sessions`, `run_sessions`,
`reported_events` and `pr_outcomes`. Where `RunIssueKey` once ran (never on
a production database) it drops `issue_key`, its check and its index,
copying nothing. `RunIssueKey` is now a no-op, kept so the migration
history of a database where it ran still matches. Reverting `RunKeys`
drops `keys`, its check and its index; nothing of the issue key comes back.

The control plane keeps only the key names the environment's live policy
declares `share: cloud`, and checks each value's length and characters. It
never runs a `branch:` expression or a `pattern`: it checks them against
the grammar when a policy is published, and the hook and the CLI run
them.

## Run limits per key

A policy with a run limit `across: key.<name>`, or any run limit with
`mode`, is refused by a server from before this revision, which doesn't
know either: upgrade the server before publishing one. The access check's
`run_limit` gains `key`, `holder` and `missing_key` for a limit per key, and
a full limit that only warns answers as `run_limit_warning`; a hook from
before this revision can't read a policy that has either, so it fails
closed. A limit per key counts `active_sessions.keys`.

## Run limits grouped by a brief field

A run limit with `group_by` counts synchronous subagent dispatches, never
runs. The access check counts nothing for it yet, because it lacks the
validated brief field and the dispatch's outcome. A connected hook from this
revision marks a call that starts a subagent with `dispatch=1`, and the
access check answers only that call: with `run_limit` carrying
`unsupported_group_by` in deny mode, or `run_limit_warning` in `mode: warn`.
Every other call and heartbeat is admitted as if the grouped limit weren't
there. The hook marks a call as a dispatch only by its tool's name:
`Agent`, `Task`, `spawn_agent` or `collaborationspawn_agent`. Cloud enforces
grouped limits only on the dispatches the hook recognises; a subagent started
any other way is admitted as an ordinary call. `plan` and `apply` refuse a connected project with a grouped limit in
deny mode, since every dispatch would be denied; `mode: warn` is allowed.

- A server from before this revision refused every call of a run under a
  grouped deny limit, and a hook from before it sends no `dispatch`. Upgrade
  the server and the hook together.
- An older server ignores `dispatch`.
- A hook from before `group_by` existed reads the compiled run limit with a
  strict schema, so it can't read a policy that has one and fails closed:
  it denies every call until it is updated. Update hooks before publishing
  such a policy.
- Local Claude Code counts project-scoped synchronous `Agent` and `Task`
  calls grouped by a reported, unclassified scalar brief field. A dispatch
  counts from admission until its matching outcome, its parent session's
  `Stop` (not a subagent's, which carries `agent_id`) or `SessionEnd`, a
  resumed session, or an hour after its session's last sign of life, renewed
  at most once a minute. The leases are kept in `dispatch-leases.json` in the
  clone's Nodrail folder. A lease file written by this revision carries a
  session ref and limit id per lease, which a hook from before it can't read,
  so it fails closed on grouped dispatches until updated.

## The step query

`nodrail runs query --source cloud`, MCP `query_steps` with a token and the
console's Insights read `GET /api/v1/runs/steps`, which replaces
`GET /api/v1/runs/receipts` and `GET /api/v1/insights/scorecard`. A server
without it answers 404; local queries need no server. It needs no migration:
it reads the tables and indexes `ScrubReceiptText` and receipt telemetry
already keep.

## Receipt telemetry (schema 3)

`telemetry.traces.receipts: true` turns a report-only project's OTLP export
into schema 3 and adds a `nodrail.contract.event` span for each declared
receipt, with only its projected fields. The step query (`GET /api/v1/runs/steps`,
Insights) can then group those finishes by a receipt field. A server from
before the step query keeps the receipt events, so they count once the
server is upgraded. A receipt whose
projection digest isn't registered is rejected either way. A CLI or SDK from before this
revision rejects a telemetry file with `receipts`, as the file's schema is
strict: the hook warns and turns telemetry off, and decisions are
unaffected. Update the CLI and hook before setting it.

Grouping by a receipt field, in report-only and connected projects alike,
reads receipts the agents report about their own work. Treat it as the
agents' account, checked for shape, not as an audit.

## What the hook sends to an older server

A server from this revision answers `GET /api/v1/runtime/capabilities`
(under the scopes that record a step) with the request features it reads
beyond what every server since `@nodrail/sdk` 0.12.0 reads:
`{ "features": ["run.keys", "receipt.checked"] }`. A connected hook's
decision sender asks once an hour, keeps the answer beside its queue in
Nodrail's own folder, and sends each decision and step in that form. A
server without the route answers 404, and is taken to read neither:

| Feature           | Without it, the sender sends                                                                                    |
| ----------------- | --------------------------------------------------------------------------------------------------------------- |
| `run.keys`        | Decisions and steps without the run's `keys`.                                                                   |
| `receipt.checked` | A declared receipt's step with its verdict, findings and usage, which such a server shows as a refused reading. |

Nothing is sent, refused and sent again in another form, so a refusal is
counted and final. This replaces the earlier per-feature retries, which sent
an item again without keys or text after an `INVALID_INPUT`, and remembered
that for a day in `no-keys.json` and `fallbacks.json` (those files are no
longer read; they can be deleted). The `@nodrail/sdk/hooks` Cloud hook
sends every request in this revision's form: against a server from before
checked receipts, a step with a declared receipt is refused and not
recorded, so a gate waiting for it stays closed. It no longer sends a call
again without `run.subject`, a permit's `subject` or a report's `measured`
when a server refuses them: every server since the control plane was
published reads all three.

## What leaves the machine: `share` on every field

From this release a hook sends a declared receipt as it read it
(`receipt.checked` on `POST /api/v1/runtime/steps`) instead of the block as
written, and every field of a contract says whether it leaves the machine:
`share: cloud` or `local` on the field, its object or its shape, and
otherwise free text stays and any other value goes, as before `share`
existed. There is no project-wide switch. The server that accepts both is
the one built from this release, with its migrations (`ScrubReceiptText`
takes what the contract doesn't share out of rows kept before, and indexes
finished steps for `GET /api/v1/runs/steps`).

- Publishing a contract with `share`, or with `share` on a shape, is refused
  by an older server: its contract schema doesn't know the key.
- An SDK older than this one refuses a compiled document whose contract
  says `share: local`, so update the CLI and the hook together.
- A hook from before this release still sends a receipt block as written;
  this server reads it to judge it and keeps only what the contract
  shares, redacted and capped.

### From earlier revisions of this line

These were never published to npm, and are removed with no aliases:

- `connect.receipt_text` in `nodrail.yaml` is refused: mark each text field
  that may leave `share: cloud`, or give its shape `share: cloud`, and run
  `nodrail apply`. `.nodrail/contracts.json` no longer carries
  `receipt_text`.
- `share: cloud` is no longer limited to free text (`share-type` is gone),
  and any field may say `share: local`.
- A fixed receipt no longer reads `reason` and `lesson`: they are notes like
  any other key. Declare them as text fields of a receipt contract to keep
  them. A run ledger line with `reason` or `lesson` no longer reads: start
  the run again (`NODRAIL_RUN`) or remove its ledger file.
- `SHARED_TEXT.receipt` is `SHARED_TEXT.value`, and `cloudValue` and
  `checkedReceipt` in `@nodrail/sdk/contracts` take no `text` argument.

The Cloud hook needs no `nodrail apply` to read declared receipts: without
the agent's contract in `.nodrail/contracts.json` it asks this server for
it (`GET /api/v1/runtime/receipt-contract`, under the scopes that record a
step), keeps a copy in Nodrail's own folder, one per Cloud and credential,
and reads the receipt with it. An enrolled installation gets `NOT_FOUND`
there, since its policy is pinned by digest: its hook reads
`.nodrail/contracts.json`, which `nodrail apply` writes. The copy only says how to read:
this server pins the digest and checks the value again, so a changed copy
can't make a receipt count. Running `nodrail apply` is still recommended,
so the hook needn't ask the server for each agent.

### Deploying it

1. Run the migrations. `ScrubReceiptText` takes what the contract doesn't
   share, and the prose of refusal reasons, out of every receipt step an
   older server kept and every receipt event received before the migration
   started, 500 rows at a time with short lock waits, and logs how many rows
   it changed and how many of those had neither their contract revision nor
   their projection left (those keep nothing of their value: nothing in it
   is declared).
2. Switch traffic to the new server, and note the time it took over all of
   it: the cutover.
3. Off-peak, run the same scrub once more with that time, for what an older
   server kept between the migration and the cutover:

   ```sh
   MIGRATION_DATABASE_URL=<the owner's URL> node --import tsx scripts/scrub-receipt-text.ts --before <cutover, such as 2026-12-02T10:00:00Z>
   ```

   `--before` is required: receipt events from that time on are the new
   server's and are never touched. Steps are told apart by the mark the new
   server writes. Run again with the same time, it changes nothing.

## Codex receipts and estimated usage cost (`@nodrail/sdk` 0.14, `@nodrail/cli` 0.12)

### Deploying it

1. Run the migrations first. `UsageCostSource` adds `usage_points.cost_source`
   (`reported`, `estimated`, `unpriced` or `unpriced_historic`) with a
   default, so the server already running keeps ingesting; the ingest from
   this release writes the column, and against a database without it every
   OTLP export fails. The migration marks the Codex token rows kept before
   it `unpriced_historic` (they never had a cost): shown as unpriced, but
   they never hold a budget. Rows an older server keeps between the
   migration and the cutover take the default, `reported`: their cost stays
   unknown, and they aren't counted as unpriced. A database where this
   migration already ran under its earlier number (`9999997000000`) takes
   it again cleanly: the column is kept, the check replaced, and the Codex
   rows it marked `unpriced` become `unpriced_historic`.
2. Switch traffic to the new server.

A USD telemetry budget (`spend: { source: telemetry }`) now holds once its
window has tokens this release's ingest marked `unpriced` (a model with no
known price): it stands as `exhausted`, with `unpricedTokens` on its
standing, and the hook denies further work with a reason that says so.
Usage kept before the upgrade never holds a budget, so deploying holds
nothing that wasn't held before. A hook from before this release ignores
`unpricedTokens` and denies with its used-up wording; a token budget is
unchanged.

### New response fields

Additive; a client that rejects unknown keys must be updated first:

| Where                                                                                                                                                                                                                                                 | Fields                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Run usage (`GET /api/v1/runs/{id}/usage`, `usage` on `GET /api/v1/runs`, `GET /api/v1/reported/runs` and `GET /api/v1/runs/{id}/overview`), its `by_model` rows, `GET /api/v1/insights/spend` rows, `spend_today` on `GET /api/v1/overview/dashboard` | `estimated_cost_usd`, `unpriced_tokens` (`estimatedCostUsd`, `unpricedTokens` in the console's DTOs) |
| A telemetry budget's standing (`GET /api/v1/runtime/budgets/standing`, and `budgets` on a run's overview)                                                                                                                                             | `unpricedTokens`, on a spend budget only, when its window has any                                    |

`cost_usd` still includes every estimate; `estimated_cost_usd` says how much
of it was estimated, and `unpriced_tokens` how many tokens no cost covers.

### Codex step hooks

- With gates, budgets or receipt contracts, `nodrail apply` adds
  `UserPromptSubmit` to `.codex/hooks.json`, beside `SubagentStart` and
  `SubagentStop`. Codex runs it only once the person trusts it in `/hooks`;
  until then a child's later turns start only when the parent hands it work
  by thread id. A hook from before this release reads the event as a
  heartbeat and records nothing, so update the CLI and the hook together.
- A child's later turns are steps of their own: `<thread id>#<n>` (`r1#2`,
  `r1#3`), recorded locally and reported in `POST /api/v1/runtime/steps`
  like any step id. The first turn keeps the thread id. An id longer than
  190 characters isn't numbered: its turns share one step, as before.
  Anything that matches step ids exactly (a dashboard, a script reading
  the ledger) sees the new ids.
- With the Codex plugin and Cloud, the first turn's receipt is the one
  kept (a known limitation): later turns' receipts aren't read there, so
  give gates that check another agent's work `since:`.
