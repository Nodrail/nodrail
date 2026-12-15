# Instrument a dispatcher

An issue can take several runs. A run can contain several attempts at the same stage. Keep the work identifier, execution context and delivery identifiers separate so you can count each of these independently.

| Identity | Lifetime | What the producer keeps |
|---|---|---|
| Work key | Whole task, including resumes | A stable value in an environment variable declared under `keys`. Export it only if appropriate. |
| `run` | One invocation of a runner | A fresh ID for each new root. Local children share it. |
| `attempt` | One execution inside that run | A new ID for each start. Use it again for that attempt's records and end. |
| `id` | One JSONL event within a run | A unique ID for every start, record and end. Keep the complete original line for redelivery. |
| `traceparent` | An explicit connection to another span | Save the value returned by a successful start when the next invocation should continue that trace. |

Use 1–128 ASCII letters, digits, dots, underscores, colons or hyphens for IDs. Generate them in the runner. Keep raw IDs local. The JSONL acknowledgement's `run` and `attempt` are opaque references. To continue a stage started with the CLI, use the original identifiers from `context.run` and `context.attempt`.

## Record a denial before dispatch

Capture the decision where the dispatcher knows it. A refused worker never starts, so its completion hook cannot report this observation. While the dispatcher's own attempt is open, submit a record on that attempt using a source of class `event`. The [sample recipe](../examples/dispatcher/nodrail.yaml) declares the names, reason vocabulary and counters. A decision to deny deployment looks like this.

```json
{"id":"d","at":"2026-01-01T00:00:01Z","run":"r1","attempt":"driver","op":"record","source":"refused","data":{"target":"deploy","reason":"missing_check"}}
```

This event increments the declared denial counter. It creates no deployment attempt, duration, token usage or receipt. If a later decision allows the work, start a new child for the actual execution. A failure after launch belongs on that child's attempt. For a ledger export, join a decision to its dispatch using an exact identifier. A separate lint decision for the same dispatch need not represent another launch decision.

A dispatcher denial is a valid observation and should receive `accepted`. A Nodrail `rejected` acknowledgement means the observation was not admitted. Keep these two counts separate.

## Retry work, retry delivery or resume

- **Retry work** while the local dispatcher is open. Keep the run and parent, give the next attempt a fresh ID and use an optional declared relationship to the earlier attempt. The [fixture](../examples/dispatcher/dispatch.jsonl) links `b` to `a` with `repeats`. Both attempts count. A shared role alone cannot establish that the second attempt was a retry.
- **Retry delivery** after losing an acknowledgement. Resend the same JSONL line with its original event ID, timestamp and payload. Expect `duplicate` while the event is retained. A changed line can produce `duplicate_id_conflict`. Do not mint another ID to silence that conflict. The convenience `stage` and `receipt` commands mint fresh IDs on every invocation. Use `record` from the start when retries must be idempotent. See [retention and collector redelivery](operator.md#record-script-evidence).
- **Resume an open attempt** after a process restart by continuing to record or end it with the original run and attempt IDs in the same local state. Do not send a new start.
- **Resume work in a new invocation** after closing the previous root. Use a fresh run ID and the same work key. Supply a saved `traceparent` only when the new invocation actually continues that span. Without it, start a separate trace and group the runs by work key. A local `parent` or relationship target belongs to the same run.

## Verify the example locally

From the repository root, run `go test -count=1 ./tests -run '^TestDispatcherRecipe$'`. It exercises the CLI with a loopback receiver. The fixture has one dispatcher, a denied deployment and two review attempts. The test replays all nine lines, then resumes with a fourth attempt. The receiver should see one denial, two reviews and four spans in one trace.

For an isolated collector with inspectable output, use Docker and Python 3. Run `make package` first if you need to build the binaries. The demo uses local images and opens no host port.

```sh
docker pull alpine:latest
docker pull otel/opentelemetry-collector-contrib:0.167.0
python3 -B examples/delivery/local.py
```

This command processes only the nine fixture lines. Look for three attempts, two receipts and zero drops. The printed temporary directory contains the collector's JSONL logs, metrics and traces. Each invocation gets fresh state. To try your own batch, run `python3 -B examples/delivery/local.py /absolute/path/to/nodrail.yaml < observations.jsonl`. Use a recipe with endpoint variable `NODRAIL_OTLP_ENDPOINT`. This lab does not forward arbitrary host variables into Docker. Keep the output directory private.

## Continue a trace with the standalone binary

With a [receiver configured](operator.md#setup) and `jq` available, the following commands show a local dispatcher and a later invocation. Use a fresh state directory for this fixed-ID sample. Keep the work key set for the whole example.

```sh
(
  set -eu
  export NODRAIL_CONFIG="$PWD/examples/dispatcher/nodrail.yaml"
  export SAMPLE_WORK=sample-01
  export NODRAIL_STATE_DIR="$(mktemp -d)"
  acks=$(./nodrail record < examples/dispatcher/dispatch.jsonl)
  parent=$(printf '%s\n' "$acks" | jq -ser '.[0].traceparent')
  ./nodrail stage start dispatch --actor runner --run r2 --attempt resume --traceparent "$parent"
  ./nodrail stage end dispatch --run r2 --attempt resume
  for i in 1 2 3 4 5; do
    ./nodrail status | jq -e '.draining == false' >/dev/null && break
    sleep 1
  done
  ./nodrail flush
)
```

Save the original start acknowledgement alongside your own checkpoint before work begins. If a runner crosses machines, carry that context explicitly. A machine with fresh local state has no history for deduplication.

## Troubleshooting

`record` produces one JSON acknowledgement per nonblank line. Branch on `status` and the stable `code`. A rejection may also include a human-readable `hint`. Explicit CLI commands keep the code on stderr and may print a second guidance line. Hook output remains neutral.

| Code | Correction |
|---|---|
| `ambiguous_root` | Use a local parent for a child or allocate a fresh run for a new root. |
| `attempt_exists` | Keep recording on the open attempt, replay the identical event, or allocate a new attempt for new work. |
| `invalid_timestamp` | Convert to UTC and format with a trailing `Z`. In Python use `dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")` for an aware datetime. |
| `stage_not_open` | Check the original start context, state directory and recipe. Send the receipt before the stage ends. |
| `invalid_receipt` | Use `record` for events and evidence. The `receipt` command requires a receipt source. |
| `invalid_context` | Pass the upstream start's outgoing traceparent without a local parent. |
| `delivery_incomplete` | Inspect `nodrail status`. If another sender is draining, wait for it before flushing. Check delivery errors before resubmitting any observations. |
