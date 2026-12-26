# Using Observe Core

## Setup

Use an OTLP/HTTP protobuf receiver with paths ending in /v1/logs, /v1/traces and /v1/metrics. If your collector uses a prefix, give Nodrail the base URL with that prefix. Use HTTPS for a remote collector. Plain HTTP is available for tests at a literal loopback IP. The sender reads NODRAIL_OTLP_TOKEN for the optional HTTPS Bearer header. A local collector can hold downstream credentials separately.

Edit a copy of the synthetic YAML recipe as trusted code. Validate it before starting your host.

```sh
export NODRAIL_ROOT=/absolute/path/to/allowed/workspace
export NODRAIL_CONFIG=/absolute/path/to/nodrail.yaml
export NODRAIL_OTLP_ENDPOINT=https://collector.example
export SAMPLE_WORK=example-work
nodrail validate --config "$NODRAIL_CONFIG"
```

The plugin receives activation variables from the host process. Include the variables selected by YAML if your host or deployment filters environment inheritance. Set NODRAIL_STATE_DIR to an absolute, owner-only 0700 directory outside your workspace when you need explicit state placement. Otherwise Nodrail uses nodrail-observe under XDG_STATE_HOME or ~/.local/state. The hook checks the resolved working directory against the resolved allowed root using path components.

When the recipe allows native names, the receiver may see bounded model, role and tool identifiers. Typed fields and environment keys are private by default. Share only the fields and keys you intend to give your collector. For artifact grouping across a native receipt and CI, declare an exact shared field on both sources and have each producer supply it. Downstream queries can join these values. Exact local references and explicit W3C context establish the edges Observe can verify.

## Enable a plugin

Unpack the matching release archive into a trusted location. Keep bin/nodrail executable. A plugin installation on a remote worker needs its platform build too.

Claude Code can load an extracted package for the current launch.

```sh
claude --plugin-dir /absolute/path/to/claude-package
```

For a persistent installation, both hosts can use the same `nodrail-local-marketplace-<version>-<platform>.zip`. Unpack the matching archive into a dedicated directory and keep it there. Preserve the hidden `.claude-plugin/` and `.agents/` folders. Use only one registration method per host to avoid duplicate observations.

For Claude Code, validate the extracted marketplace and its plugin, then register it with Claude Code.

```sh
claude plugin validate /absolute/path/to/unpacked-marketplace --strict
claude plugin validate /absolute/path/to/unpacked-marketplace/claude-code --strict
claude plugin marketplace add /absolute/path/to/unpacked-marketplace
claude plugin install nodrail-observe@nodrail-local
claude plugin list
```

For Codex, register the same directory through its own CLI.

```sh
codex plugin marketplace add /absolute/path/to/unpacked-marketplace
codex plugin add nodrail-observe@nodrail-local
codex plugin list
```

Open /hooks in interactive Codex and review the exact commands and their resolved package before trusting them. Re-review when the host asks after an archive update. [Codex packaging](https://developers.openai.com/plugins/build/plugins) · [Codex hooks](https://learn.chatgpt.com/docs/hooks) · [Claude Code plugins](https://code.claude.com/docs/en/plugins/manifest-reference)

## Native observations

Both plugins observe session and subagent start/end events, pre/post tool events and turn stop. Claude also registers PostToolUseFailure. Only a host-reported matching child identity establishes a direct tool caller. A tool can belong to a session with its direct caller unknown. Absence of a matching terminal event yields an incomplete interval. Native durations measure the wall-clock distance between observed hooks and include host scheduling.

For an exact role with a receipt binding, a child can use a terminal fenced JSON block tagged nodrail-receipt. Its fields must match the declared receipt shape. Claude versions that hand back a report through another tool may omit the final assistant message from the hook. A script record is the fallback. General prompt text, transcript locations, tool arguments and tool results are never stored or exported. The transcript itself is not opened unless [`projection.usage`](#tokens-per-stage-and-attempt) is on. [Failure details](#why-a-tool-call-failed) are an opt-in reduction of the error and command to fixed values.

Codex PostModelRequest can map numeric token_usage leaves into a declared source. The host can return null or omit the leaf. An unavailable configured reading increments a local diagnostic. Model and token availability varies by host version. A synthetic mapped zero is covered by adapter tests. Use script data for explicitly reported consumption from sources with reliable measurements.

## Why a tool call failed

By default a failed tool call exports only `nodrail.tool.failure`. Two independent options in the root recipe add detail. Both are off unless you set them, like [token counts](#tokens-per-stage-and-attempt).

```yaml
projection:
  failures: true     # why a tool call failed
  native_ids: true   # the host's own session and tool-call IDs
```

To enable an option on a recipe that is already in use, close open sessions and run `nodrail flush`. Edit the recipe only after flush exits 0. It exits 3 when work is deferred, unavailable or permanently rejected, and editing the recipe then discards the telemetry that is still unsent. After the edit, run `nodrail status` with the same environment as the hooks. Until a foreground command starts the new configuration, hooks wait in the local inbox.

`failures` adds these fields to the `nodrail.tool.end` log and the tool span.

| Field | Value |
|---|---|
| `error.type` | One of the types below |
| `process.exit.code` | The exit code of a `Bash` or `PowerShell` call, when the host reports one |
| `nodrail.tool.program` | The program of a `Bash` or `PowerShell` call, such as `npm`, without its path or arguments |

| `error.type` | Meaning |
|---|---|
| `interrupted` | The host reported that the call was aborted |
| `timeout` | The host stopped a command after its time limit, or the error starts with `ETIMEDOUT` |
| `non_zero_exit` | A shell command finished with an exit code other than zero. 127 usually means command not found |
| `not_found` | The error starts with `ENOENT` or with Claude Code's `File does not exist.` |
| `permission_denied` | The error starts with `EACCES` or `EPERM` |
| `_OTHER` | Nothing above matched |

Nodrail reads the error text and command in the hook process and keeps only a type, a number and a listed name. The text itself is never stored or exported. The program is exported only when it is on a [built-in list](../internal/hosts/failure.go) of common tools. It is absent for other programs, and for pipelines, lists and substitutions, where the failing program is unknown. A command run through a wrapper such as `sudo`, `timeout` or `env` has no program name either. A command can print a line that looks like the host's timeout message, so treat the type as a description of the error text.

These fields come from the Claude Code [PostToolUseFailure hook](https://code.claude.com/docs/en/hooks#posttoolusefailure). It does not run when a call is denied or its input is rejected, so those cases produce no failure. Codex has no failure hook. It runs PostToolUse after a failed command too, in an undocumented form, so Nodrail reports no failure for Codex.

Count failures by type with the built-in `@tool_failure` source. It requires `failures: true` and accepts `error.type` as its only label.

```yaml
observations:
  tool.failures: {kind: counter, from: "@tool_failure", by: [error.type]}
```

`native_ids` adds the host's session ID as `session.id` and its tool-call ID as `gen_ai.tool.call.id` to the logs of hook events and to native spans. Nodrail's opaque references stay. Claude Code's [own telemetry](https://code.claude.com/docs/en/monitoring-usage) carries the same `session.id`, and the same tool-call ID as `tool_use_id`. Join on them to read the full error or cost there, if you enabled it. Codex hooks supply both IDs too. Late receipt logs and `nodrail.stage.incomplete` logs do not carry them, script records never do, and they are never metric labels.

## Tokens per stage and attempt

`usage` exports how many tokens each Claude Code session and subagent used. It is off by default.

```yaml
projection:
  usage: true
```

Claude Code hooks carry no token counts. With this option on, the hook process opens the session's local transcript file, reads the usage numbers and closes it. It keeps the request time, model name and four token counts of each model request. Prompts, answers, tool contents and the file's path are never stored or exported. With the option off, no transcript is opened. Enable it on a recipe in use [the same way as the options above](#why-a-tool-call-failed).

| Work | Read when | Reported on | Stage |
|---|---|---|---|
| Subagent | It stops | `nodrail.attempt.end` log and `nodrail.attempt` span | The stage its role maps to, if any |
| Session, without its subagents | It ends | `nodrail.session.end` log and `nodrail.session` span | The stage that launched it, if any |

Add both kinds for the total of a run. No request is in both, because Claude Code keeps subagent requests in separate files. A headless session gets a stage when a script starts one with [`nodrail stage start`](stages.md#start-a-stage-from-a-script), passes its `traceparent` to the host as `NODRAIL_TRACEPARENT`, and the stage is still open when the session starts. Both must use the same recipe and state directory. The stage then appears on the session's logs and span too. In any other session the tokens belong to the run only. Tool and skill stages get no tokens, because one model request can serve several of them.

| Field | Value |
|---|---|
| `nodrail.usage.status` | `complete`, `partial` or `unavailable` |
| `gen_ai.usage.input_tokens` | All input tokens, **including** both cache counts below. Claude's own `input_tokens` excludes them |
| `gen_ai.usage.output_tokens` | Output tokens |
| `gen_ai.usage.cache_read.input_tokens` | Input tokens read from the cache |
| `gen_ai.usage.cache_write.input_tokens` | Input tokens written to the cache |
| `gen_ai.response.model` | The model, when only one was used. Names that do not look like a Claude model become `_OTHER`. A custom name that starts with `claude-` is exported |
| `nodrail.usage.models` | The number of models, when several were used |

The `gen_ai` names follow OpenTelemetry's generative AI conventions, which are still in development and may change.

| Status | Meaning |
|---|---|
| `complete` | Every request that the transcript records since the work started had final counts. Requests that Claude Code does not record are [not included](#requests-that-are-not-counted) |
| `partial` | Part of the usage is missing, so the numbers are a minimum. The conversation was compacted during the work, a line was damaged or unfinished, a response had no readable count, another response was due, or the file was too large to read back to the start |
| `unavailable` | No usage could be read. No numbers are sent, and it is never reported as zero |

The `nodrail.usage.tokens` counter adds up `complete` usage only. Its labels are `nodrail.usage.type` (`uncached_input`, `output`, `cache_read` or `cache_write`, which do not overlap), `gen_ai.response.model` and, when known, `nodrail.stage`. After 20 model names in one state directory, further names count as `_OTHER`. Compare the number of `partial` and `unavailable` spans before you rely on the counter. The `usage_unavailable` counter in `nodrail status` counts matched work without usage.

To get the tokens spent per accepted result, join the attempt's usage with its receipt or evidence on `nodrail.attempt` in your own backend. Nodrail exports no prices.

### Requests that are not counted

Claude Code makes some model requests without writing their usage to the transcript. Nodrail does not estimate them.

- **Compaction.** The transcript shows that it happened but not its tokens. The status is `partial`, or `unavailable` if the work did nothing else. A session resumed after the compaction is not affected.
- **Requests that leave no trace.** The one that `/model` makes is an example, not the only case. Nodrail cannot detect them, so the status can still be `complete`. Read `complete` as complete for what the transcript records, not as the amount billed.

### Other limits

- The transcript format is undocumented and Claude Code can change it. Expect `partial` or `unavailable` after such a change.
- Claude Code writes the file with a short delay. `complete` describes the file as it was read, and a last request that was not yet written is missed.
- A session that is killed never ends, so its own usage is not reported. If the same launcher resumes it, the next end includes that usage. Usage is not divided between the runs that a compaction creates. The last one reports what the transcript records for all of them.
- If a stop hook makes a subagent continue, tokens after its first stop are not counted. A stop that matches no start has no span, and its usage is `unavailable`.
- Only regular `.jsonl` files are read, at most the last 16 MiB and 4,096 requests, for at most 100 ms. The file itself must not be a symbolic link. Links in its parent directories are followed, and its location is not checked.
- Codex describes its transcript as unstable for hooks, so it is not read and this option does nothing for Codex. Map `token_usage` from its PostModelRequest hook with `hosts.codex.usage` instead.

## Claude Code continuations

Claude may reuse both the agent ID and prompt ID on a later `SendMessage`. The default `strict` mode leaves reused IDs ambiguous. If the host delivers start and stop hooks in order, opt in per recipe in `nodrail.yaml`. The setting composes with receipt bindings contributed by a module.

```yaml
hosts:
  claude-code:
    continuations: ordered
```

Group native attempts by `nodrail.agent.ref` within one capture. Each accepted start has its own `nodrail.attempt`, span and, when mapped, stage reference. A continuation carries `nodrail.agent.previous` and `nodrail.correlation=ordered`. Filter on that attribute to separate inferred pairs from first executions. Count durations from completed spans only. An agent may produce several receipts with the same verdict.

With ordered matching, a background agent can finish under a different parent prompt on its first execution. When both prompt IDs are present and differ, the stop must identify a single open start in the same session by agent ID and matching nonempty role. It must carry a response digest and occur at or after the start. Reusing an agent ID requires a closed previous occurrence and a matching role. On resumed executions the start and stop prompt IDs must match or both be absent. These checks cannot distinguish every resume. For replay checks the adapter digests the final response locally. The pilot translator preserves a comparison digest before reducing a reply to its declared verdict. The state retains only keyed comparison values for the active identity and exports neither the comparison values nor the text. Matching never reads a transcript.

An identical response under the same prompt, including a repeated empty response, can be a delayed duplicate. A `possible_replay` leaves the new start open for a distinct stop. Overlapping starts stay ambiguous. Replay history is bounded to 64 completions per retained identity. Further reuse fails closed. Expiry or eviction removes that identity's history. A previously unseen delayed stop can still be indistinguishable from a genuine completion. Use strict mode or explicitly identified script attempts when ordering cannot be assumed.

An untyped Claude stop with no corresponding interval remains in the logs as `nodrail.incomplete=untyped_stop`. It increments `native_untyped_stops` separately from `native_unmatched_stops`. Its origin is unknown. Neither diagnostic generates a duration or receipt. `native_continuations_completed` is a subset of `native_attempts_completed`.

## Observe one agent or several

Use [the stages recipe](stages.md) when one agent changes responsibilities within a session or delegates work. Declare exact agent, tool and skill matches in YAML. For internal transitions that produce no observable hook, report a script start with `stage`. See [the tested boundaries](stages.md#declare-how-a-stage-starts).

## Record script evidence

See the [dispatcher guide](dispatchers.md) for run identity, resumes, denied dispatches and rejection hints. Parse acknowledgement codes independently of optional human-readable hints.

Use [`nodrail schema SOURCE`](structured-output.md) to give a headless agent the exact fields declared for a source. The runner can submit the result through `receipt` or include it as `data` in a script record.

After setting the config and destination environment, pipe JSONL to the standalone command.

```sh
nodrail record --config "$NODRAIL_CONFIG" < testdata/script.jsonl
nodrail status --config "$NODRAIL_CONFIG"
nodrail flush --config "$NODRAIL_CONFIG"
```

Record returns one acknowledgement per nonblank input. Use a stable producer event ID to retry admissions within the deduplication window. A start acknowledgement can carry traceparent for an explicitly related start in another process. A JSONL line with links must name a declared relationship and an exact target attempt in its run. A source route identifies who reported the fields.

An open JSONL stream can start delivery while it is still reading input. An accepted acknowledgement means the local write committed. It does not confirm that your collector accepted every signal. The reader checks the configuration before each local transaction. If you see `generation_changed`, restart the reader with the intended configuration. Drain the queue before changing configuration or destination if you need to keep pending observations. A real configuration change still retires the previous queue.

Send a short finish sequence in one write when possible. When the input buffer already holds consecutive valid `record` lines followed by a newline-terminated `end` for the same run and attempt, the CLI commits up to 16 lines together before replying. This closes the window where a producer could receive a receipt acknowledgement and interrupt the recorder before it saved the end. A storage failure rejects the group. Duplicate IDs and validation decisions still have individual acknowledgements.

The reader never waits for a future line to complete a group. Separate writes, buffer boundaries, malformed lines and changes of attempt can split transactions. A process killed before commit can still leave the whole finish unrecorded. Keep the original payload until all replies arrive and retry identical events if acknowledgement is uncertain.

When a stable event has multiple signals, Nodrail retains its fingerprint while any new-format request is pending, including an in-flight claim that crosses the retention cutoff. An identical retry receives `duplicate`. A changed payload using that ID receives `duplicate_id_conflict`. Completed history is limited by retention and capacity. Keep event IDs unique and never rely on deduplication across state directories, configuration changes or history expiry. Drain older binaries' pending requests before upgrading because previously queued batches lack this event association.

## Check instrumentation health

`nodrail status` shows local counters. With the destination configured, `nodrail status --export` also queues one `nodrail.health` OTLP log. The printed status and log describe the state before that snapshot was queued. Use `nodrail flush` to drain pending requests before shutdown. Snapshot delivery uses the ordinary bounded queue. Watch for command failures and `diagnostics_dropped` when an incomplete-stage log cannot fit.

For each matching measure, `missing_sample` counts omitted numeric fields and `invalid_sample` counts unusable values such as negative counter increments. Neither produces a zero. A real zero is exported. An optional price can be legitimately unknown, so compare these counts with declared coverage dimensions. Errors before admission are visible through [SDK diagnostics](../sdk/python/README.md#check-coverage) and process stderr. They cannot appear in the recorder's delivery counters.

Read the latest snapshot per local state or compare counter changes over time. Summing snapshots double-counts prior activity. The body includes queue depth, oldest pending age, active intervals, inbox depth, held entries, admission warnings and cumulative `counters`.

| Question | Counters |
|---|---|
| How many stage occurrences ended or lost tracking? | `stages_started`, `stages_completed`, `stages_incomplete`. Inherited references and point observations do not create additional occurrences. |
| How often could a tool be attributed to an explicit owner? | `tools_with_owner` out of `tools_started`. |
| How many attempts had a receipt or evidence? | `attempts_with_receipt` and `attempts_with_evidence` out of `attempts_started`. Each category counts an attempt once, even with repeated records. |
| Did native stops pair with starts? | Compare `native_attempts_completed` and `native_unmatched_stops`. A stop is a hook observation. Repeated stops need not represent separate executions. |
| Did two projected outcomes disagree? | `receipt_conflicts` counts affected attempts. Check the corresponding `nodrail.receipt.state` before using outcomes. |

These counters cover observations Nodrail admitted. They cannot reveal a silent stage change, prove a receipt was correct or count hooks that never reached Nodrail. See [stage reporting](stages.md#read-the-results) for incomplete intervals.

An agent's terminal receipt requires a matched attempt. When a stop cannot be matched, a valid receipt is withheld from records and measures. Look for `nodrail.receipt.state=unmatched` and the cumulative `unmatched_receipts` count. Identifiable replays can instead increment `duplicate`. If both hooks provide a recognized role or tool name, conflicting names prevent closure even with name projection disabled. A later matching stop can still close the interval.

Claude may send another `SessionStart` while a child is working. Within one local store and configuration generation, a host session ID scopes the child and tool IDs. A matched child keeps its original run, span, stage and start time across those session occurrences. A new host session ID, a separate store, eviction or expiry breaks that continuity. Reusing an ambiguous agent ID cannot establish another verified result. An undeclared role can still produce timing and tool spans. Only mapped roles produce receipts.

A Claude Code or Codex session can join the trace of the process that launched it. Set `NODRAIL_TRACEPARENT` in the host's environment to a start acknowledgement's `traceparent`. The Python SDK's `child_env()` does this for you. The session span becomes a child of that span with `nodrail.parent.kind=remote`, and its subagents and tools share the trace. Several sessions may name the same parent. Every `SessionStart` reads the variable again, so a resumed session joins the trace of its current launcher while work already open keeps its original trace. A missing or malformed value starts a new trace. The generic `TRACEPARENT` is ignored by hooks.

The Claude adapter checks `SubagentStop.last_assistant_message` and successful `SubagentHandback` deliveries in `PostToolUse.tool_input.message` using the existing exact role binding in `hosts.claude-code.receipts`. The latter requires a matched pre-hook, tool ID, agent ID and matching agent type. The adapter never takes a receipt from a transcript. The optional pilot translator converts its declared plain-text format to the fenced JSON format on a private copy of either message.

A successful delivery can precede the stop. Only its export projection is held with the bounded attempt. Equal results count once. Conflicting results available at close suppress the outcome. A successful delivery after a matched stop can supply a missing result when its tool started on that same attempt. An already exported result cannot be retracted. A conflicting late delivery is flagged and produces no additional outcome. Group records by attempt and check conflicts before scoring.

For elapsed time, subtract the span start from its end. Native hooks use arrival time, so elapsed time includes idle periods. A three-hour matched attempt contributes 10,800,000 ms to a configured `@attempt` duration histogram. Use [stage rules](stages.md) to identify phases with real boundaries. To measure concurrent station work in a phase, merge overlapping intervals within each invocation. Keep gaps separate unless explicit events identify a cause.

For a pilot, compare a sample of runs with an independent record of the expected starts, ends and receipts. Check `inbox_write_failed` and the legacy `hook_lock_timeout_seen` even when `dropped` is zero. A flush can only recover observations already on disk. Exclude affected runs from comparisons until reconciled. Check the exit status of explicit stage and receipt commands. For retries after an uncertain result use the JSONL protocol with a stable event ID from the first submission. Repeating a convenience command generates a fresh event ID.

## Delivery and removal

Capture admits projected data locally and wakes a bounded sender when a request is due. A host may stop its descendants. Run flush periodically or before shutdown if you need to drain pending records. Flush exits 3 if work is deferred, unavailable or permanently rejected during that pass. Partial success is terminal for that request. A lost response can result in redelivery with stable event IDs. Check status for pending, retries, drops, partial rejection, expiration and incomplete intervals.

The default limits are 16 MiB, 4,096 items, 4,096 active intervals, 24-hour retention, eight delivery attempts and 250 ms for ordinary state lock acquisition. The native inbox and the outbound queue each have an independent allowance of `limits.queue_items` and `limits.queue_bytes`. Budget disk space for both. One sealed hook is limited to 1 MiB. On recovery, current-generation inputs older than `limits.ttl_seconds` increment both `inbox_expired` and `dropped`. A full outbound queue leaves unapplied inputs in the inbox.

Native hooks publish locally before background state processing. They make no foreground network requests. The short publication lock, process startup and disk sync can still delay a hook. `limits.lock_ms` (1–250) governs ordinary state lock waits and the slow recovery warning threshold. A detached worker can initialize an empty store but cannot rotate an existing destination. Drain old inputs and exports before changing the destination. Run `nodrail status` with the new configuration and endpoint to initialize the next generation. A background recovery pass has a separate lock wait budget of up to four seconds. If the lock stays busy, another hook or an explicit `nodrail flush` can recover the files.

Check `nodrail status` or the health snapshot from `nodrail status --export` before declaring a drain complete.

| Signal | Interpretation |
| --- | --- |
| `inbox_pending` | Current-generation hooks awaiting processing. Check this alongside outbound `pending`. |
| `inbox_held` | Entries for another configuration or destination. These consume space and stay on disk. Never forward them to the new destination. Drain each generation before switching. |
| `inbox_processed` | Cumulative processed input count. One hook can generate several OTLP requests. |
| `inbox_delayed` | A recovery pass exceeded the ordinary state lock budget. Check outstanding counts to confirm recovery. |
| `inbox_write_failed` | Publication encountered an error, including capacity limits. Compare with host records before retrying. |
| `hook_lock_timeout_seen` | Historical warning from the previous hook implementation. |

The three warnings are sticky, best effort and carry no event payload or count. A host kill before publication or an unwritable directory can leave no warning. Neutral hook JSON only indicates that the host may proceed.

The state file includes base64 and JSON overhead, plus a temporary second snapshot during atomic replacement. State and identity files use mode 0600. Revisions and explicitly shared work keys are pinned at start where observed. Changes to trusted configuration or destination retire the prior in-scope queue on the next command against the new generation.

Unset NODRAIL_CONFIG or remove the relevant host binding to opt out. For a one-off Claude Code launch, omit the plugin directory. For a local marketplace installation, use `claude plugin uninstall nodrail-observe@nodrail-local` or `codex plugin remove nodrail-observe@nodrail-local` as appropriate. If the marketplace served only Observe, use `claude plugin marketplace remove nodrail-local` or `codex plugin marketplace remove nodrail-local` in the respective host. Keep the extracted directory until both hosts have finished using it. Remove dedicated state only when you no longer need its pending telemetry or counters. Your receiver controls already delivered data.

## Live Codex verification

Create a disposable Git workspace containing only marker.txt with the value NODRAIL_TEST_MARKER_742. Use a separate CODEX_HOME, sign in with Codex in that profile, install the native packaged plugin using the local marketplace, and review its commands through /hooks in that profile. Set the test variables to these absolute paths and an available small model with shell tools and subagents.

```sh
export NODRAIL_TEST_CODEX_HOME=/absolute/path/to/disposable/profile
export NODRAIL_TEST_CODEX_ROOT=/absolute/path/to/disposable/workspace
export NODRAIL_TEST_CODEX_MODEL=gpt-6-luna
make e2e-codex
```

The test collector binds only to loopback. The test validates the host’s JSON event stream independently of the plugin’s telemetry and writes sanitized results. A fresh Codex profile may require interactive sign-in. Remove the disposable profile when finished with the live test.

## Concurrent hooks and delivery

Each Claude Code or Codex hook writes a filtered observation to its own encrypted file in the private state directory. A separate publisher lock orders the files independently of the snapshot and sender locks. The projection includes correlation inputs, timestamps, configured fields, keys and revision. Treat it as sensitive. The local AES-GCM key (`inbox.key`) and entries have mode 0600. Keep them together and protect the directory. Anyone with access to both can decrypt the entries. Never delete or replace the key with outstanding entries.

A detached worker or a flush processes up to 256 ordered entries per transaction. The snapshot records their admission IDs with the correlated state and outgoing requests before removing the files. A restart can skip already committed files even if cleanup was interrupted. Each new invocation of a native hook can create a new admission ID. Avoid manually replaying a hook after an uncertain result.

The sender claims up to 16 queued requests at a time and persists their results together. A retryable failure defers later requests on that signal. A worker that uses its 12-second slice can hand due work to a successor. Future retries still need a later wakeup or explicit flush. A crash before results are committed can cause redelivery. The shared snapshot still grows with retained state, and hooks still incur process startup cost. For synthetic load tests and their limits, see [verification](verification.md).
