<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../../docs/media/nodrail-dark.svg">
  <img src="../../docs/media/nodrail.svg" alt="Nodrail" width="158">
</picture>

# Trace Python functions and subprocesses

A decorator can tell you how long a step took. A declared field can tell you how much work it did. Keep function arguments and return values in your process and select the measurements you want to share.

[Install from source](#run-a-first-example) · [Select fields](#extract-only-what-matters) · [Check coverage](#check-coverage) · [Recover after failures](#keep-evidence-across-recorder-failures)

## Observe a function or command

The Python SDK can time an ordinary function or an existing executable. Neither requires an agent host, a checkpoint or a scheduler. With the recorder configured as below, add a decorator to the function you want to measure.

```python
import nodrail

nodrail.instrument()

@nodrail.observe("clean")
def clean(rows):
    return [s.strip() for s in rows]

clean(["north ", " west"])
```

For any external command, use a literal operation name and pass the program and arguments after `--`.

```sh
printf 'north\nwest\n' | python3 -m nodrail run lookup -- grep -F west
```

The command inherits stdin, stdout and stderr. The wrapper returns the child's exit status, translating a termination signal to 128 plus its number. It records no command arguments or stream contents. Choose short, stable names. A named command needs no stage declaration. The three-line starter gives it a duration. Check stderr and the receiver even when the child succeeds. Any language can also submit [JSONL directly](../../docs/dispatchers.md) to the same Go recorder.

Python 3.9+ can send explicit observations to the installed Go recorder. Importing the package has no effect on existing processes. Run `python3 -m pip install ./sdk/python` from the engine directory inside a virtual environment. The SDK validates both [compact recipes](../../docs/recipes.md) and expanded JSON through a matching binary supporting `config expand --sdk`. No Python YAML dependency is needed. An older binary leaves observation disabled and produces a warning.

## Run a first example

From the repository root, build the Go binary and use a local OTLP HTTP receiver. Standalone scripts can point both the SDK and the recorder to the same file. Keep the private state directory outside the workspace.

```sh
go build -o ./nodrail ./cmd/nodrail
export NODRAIL_BIN="$PWD/nodrail"
unset NODRAIL_RECIPE
export NODRAIL_ROOT="$PWD"
export NODRAIL_STATE_DIR="$(mktemp -d)"
export NODRAIL_CONFIG="$PWD/sdk/python/nodrail.yaml"
export NODRAIL_OTLP_ENDPOINT=http://127.0.0.1:4318
"$NODRAIL_BIN" validate --config "$NODRAIL_CONFIG"
```

## Extract only what matters

The example below emits the number of rows and a quality decision from a normal return value. The recipe selects the fields. The SDK leaves the result intact.

```python
import nodrail
nodrail.instrument()

@nodrail.observe("normalize")
def normalize(rows):
    return {"count": len(rows), "summary": '{"quality":"ok"}'}

normalize(["a", "b", "c"])
```

This excerpt from [nodrail.yaml](nodrail.yaml) uses block YAML for readability. Its sources, field types and measures live under `observe`.

```yaml
python:
  functions:
    normalize:
      rules:
        - event: usage
          fields: {units: output.count}
          constants: {available: true}
          receipt:
            source: decision
            from: output.summary
            format: json
            fields: {name: quality}
    lookup:
      rules:
        - event: finished
          fields: {code: output}
```

The function name selects a configuration. An optional `actor` or `stage` labels its span. Decorators support ordinary functions and coroutines, including nested calls. A generator's call ends when it returns the iterator. To time iteration put the consuming loop inside an observed function. Recorder calls are synchronous, including those made from coroutines.

- The first matching rule runs. Set `on` to `return` (default), `raise` or `always`. A `when` map matches all path and literal value pairs. Paths traverse dictionaries and sequences using `args`, `output` and `error.type` or `error.signal`. A list of path segments allows literal dots in keys. The observer never evaluates Python expressions.
- `fields` projects named scalars. A constant can supply a fallback for a missing field. `capture` selects a numeric extraction binding. The recorder still validates the configured types and export policy. A raised exception propagates unchanged. No exception message is included.
- Receipts support `json`, the last line of `jsonl`, and `key_value_block`. JSON can specify an `owner` path to match the actor. A text block requires a literal `header` such as `CHECK {actor}` and a field `separator`. The final block must belong to this actor. A declared `trailer` may follow it. Ambiguous duplicate fields produce no receipt. Extraction reads at most 1,048,576 characters by default.

Explicit calls are also available when a decision exists only in application logic.

```python
with nodrail.run("workflow", task="job-1"):
    with nodrail.stage("validation"):
        nodrail.event("finished", code=0)
        nodrail.receipt("decision", name="ok")
```

The Python adapter reads `python` from the recipe. Only `observe` goes to the Go engine. An engine-only config also supports explicit calls. Each event and receipt uses a declared source and shape. Stages require a declared stage. With no active context, module-level events and receipts have no destination. One call to `run` creates a fresh root. Use `stage` for nested work. The decorator wraps synchronous functions.

## Observe selected subprocesses

With the sample recipe, `subprocess.run(["sample-worker", "--json", "--role", "check"], capture_output=True)` creates a verifier attempt. Provide your own command or use the isolated test below. A response containing `{"stats":{"used":13}}` contributes 13 units. Missing output produces an unavailable observation. Zero is a reported amount. The adapter leaves subprocess return values and exceptions intact.

- `commands` applies only after `instrument()`. The wrapper matches the exact executable string and all required argument tokens. It ignores shell strings, executable overrides and direct `Popen` calls. An optional argument selects an actor from a literal mapping. Unmapped values use the configured actor. The first matching rule wins.
- Automatic observation reads only stdout already captured by the caller, up to 1,048,576 bytes or characters by default. Change this with `max_output`. Only finite numeric paths in `extract` and explicitly configured facts go to the recorder. Use `min` for lower bounds and `present` for coverage. Keep identifiers in keys. Use bounded dimensions for metrics. Explicit evidence must also pass the engine's sharing rules.
- For a provider managed with `Popen`, pass its parsed result to `span.capture("usage", response)`. Use one producer per observation. Do not combine automatic command rules and explicit captures for the same provider charge. Separate native and script attempts have independent IDs. There is no implicit cross-host deduplication.
- The wrapper is process-wide. Set it up once before starting workers and call `uninstrument()` when finished. No model library or OS tracing is required.

## Context and delivery

### Map existing lifecycle callbacks

Use `target: run` on a function whose calls describe existing work. This avoids creating one attempt for every callback. Bind a client once per run with `client.bind("shift", None, root_id)`. The first argument names a profile under `python.runs`. An empty profile needs no disk checkpoint. The root ID identifies the first start. For concurrent independent runs use separate clients and `@client.observe(...)` on their callbacks. The module-level decorators use one process-wide client.

```yaml
python:
  runs:
    shift: {}
  functions:
    scan:
      target: run
      rules:
        - when: {args.record.phase: in}
          start: {id: args.record.barcode, actor: args.record.bin}
        - when: {args.record.phase: out}
          end: args.record.barcode
```

A child starts only under an open root. The matching end can record fields and a receipt before closing. A start can declare a `deny` rule with `when`, `event`, `fields` and a `container` actor for a refused root. A refused child emits a parent event and creates no child attempt. An end without a matching start increments `unmatched_end` and produces no fabricated duration. See the [stockroom tests](tests/test_observe.py) for a complete example.

For durable work, give the profile a `scope` list of caller-supplied values, pass a checkpoint directory and use the lineage settings below. Optional `interval`, `identity` and `ticket_env` consume a matching incoming ticket. `parent_env` can carry the upstream trace parent. Use the same state directory for both sides of an interval.

### Shell helpers

Load the installed Bash helpers with `source "$(python3 -m nodrail shell)"`. Use `nr_run lookup -- grep -F west` for direct observation. For timed handoffs, the sequence is `nr_begin waiting "$item" scheduled`, optional `nr_event change action=redispatched reason=restart`, then `nr_handoff ./my-runner` or `nr_finish cancelled`. The handoff passes `NODRAIL_TICKET` to the receiving program, which closes the interval during binding. Keep one open ticket per shell or use a subshell per concurrent operation.

### Explicit context

Use `with root.child("worker") as span:` inside worker threads. For a new process, pass `env=root.child_env()` to a child that calls `nodrail.run`. This passes the acknowledged trace parent and declared key environment. For drivers with explicit callbacks use `client = nodrail.instrument()`, `span = client.run(actor, keys=keys).start()`, then `span.event`, `span.receipt` and `span.end()`. A manually started span is explicit and does not change the ambient context.

`lineage(client, directory, scope, resumed=...)` maintains an atomic `nodrail.json` checkpoint under a caller-held lock. In `python.lineage`, the four ordered keys represent stable work, current invocation, predecessor and launch category. The three labels represent first launch, relaunch without saved progress and resume. If `resumed` is omitted, the SDK checks the configured checkpoint's matching scope and the truthiness of its resume field. A conflicting scope leaves the checkpoint intact.

For same-host work intervals, configure `python.intervals`. Each profile names an actor, identity key, unique interval key, inherited keys to clear, start and end bindings, category field, duration field in milliseconds and handoff category. Pass the token once inside the same launcher. It contains the identity, so keep it private. A missing or mismatched token cannot establish a duration.

```sh
token=$(python3 -m nodrail begin waiting "$item" scheduled)
python3 -m nodrail event waiting "$token" change action=redispatched reason=restart
NODRAIL_TICKET="$token" ./my-runner
```

The receiving script calls `nodrail.handoff(client, "waiting", item, token)` and passes the returned keys into its new root. To cancel instead, use `python3 -m nodrail finish waiting "$token" cancelled`.

## Keep evidence across recorder failures

The default `direct` mode retries transient failures within the call budget. A timeout or OS error leaves the client enabled for subsequent observations. Enable a durable local queue when inputs must survive process exit or longer outages. With a matching recorder, add this to a compact recipe with the `execution` module.

```yaml
observations:
  batch: {kind: identity, env: BATCH_ID, share: export}
python:
  delivery:
    mode: durable
    timeout_ms: 1000
    attempts: 3
    retry_ms: 30
    liveness_key: batch
```

The optional liveness key must be an exported identity. Supply a unique value for each execution, for example `client.run("blend", keys={"batch": uuid.uuid4().hex})`. A process-held file lock marks a live root on the same host. An unlocked marker with no end and no pending evidence indicates abandonment. It cannot establish the business result. Older captures without a marker can only be classified as stale or unknown. The pilot's `extensions.reporting.stale_after_seconds` controls the silence threshold. Include child activity in the last-seen time.

Durable mode commits the JSONL event and its exported context in a private SQLite journal under `NODRAIL_STATE_DIR/python-outbox` before calling the recorder. It retains IDs, actor and stage names, parent context, timestamps, exported fields and keys. Choose non-sensitive identifiers. Credentials and raw callback payloads are excluded. Local-only observation fields are refused in durable mode. Use only exported fields in these event shapes. Protect the state directory with mode 0700 outside the workspace.

A queued acknowledgment means local persistence. The recorder returns `accepted` or `duplicate` on admission, and its own export queue handles receiver outages. A buffered start can have children but has no immediate remote traceparent. The next send retries pending events in order. A queued root end also requests another drain. The pilot retries at launcher exit. Standalone producers can call `client.flush(timeout=5)` or use the following commands in the original environment.

```sh
python3 -m nodrail status
python3 -m nodrail flush
"$NODRAIL_BIN" flush
"$NODRAIL_BIN" status
```

SDK flush retries only its matching configuration path, recipe and destination. Check `other_scope` even after a successful flush. Restore the original environment to drain older records. Keep the receiver available. A new endpoint cannot drain a previous endpoint's journal. The SDK has no background service.

The journal reuses `limits.queue_items`, `limits.queue_bytes` and `limits.ttl_seconds`. Payload size excludes SQLite overhead. When full, existing rows remain intact and new writes report `outbox_full`. Expired or rejected records are held for inspection and consume capacity. They do not block healthy rows while space remains. Do not remove pending data or blindly replay expired IDs. Replay deduplication depends on the recorder retaining the event identity. Storage failures, failed initial configuration, a crash before a commit, and events a producer never emits cannot be recovered by this mechanism.

## Check coverage

Keep the client returned by `nodrail.instrument()`. Check `client.enabled` on startup and inspect `client.diagnostics()` before discarding it. Diagnostics are thread-safe, per-client counts. They stay in the application process. Warnings use fixed reason codes, excluding input values, exception text and receipt contents. Each client generally warns once per reason. An intentional filter miss is quiet.

| Signal | Interpretation |
|---|---|
| `filtered` | An applicable condition did not match. No measurement was requested for that call |
| `condition_unresolved`, `projection_missing` | A condition or selected field could not be found in the actual payload. Check the callback signature and paths |
| `unbound_callback`, `missing_parent`, `unmatched_end`, `duplicate_start` | Check the root binding and pairing IDs. `open_callbacks` is the number of callback starts still awaiting an end |
| `receipt_unverified`, `invalid_observation` | Check ownership, grammar, types and allowed categories |
| `measurement_missing` | A numeric extraction failed. If the binding declares a presence field, the SDK also records the explicit absence and suppresses the warning |
| `recipe_invalid_or_incompatible` | Run `nodrail validate --config FILE` with the matching binary and check the absolute paths |
| `recipe_changed`, `destination_changed` | The SDK skipped a write after the configuration or receiver changed. Restore the original and drain it before switching |
| `state_unavailable` | Check lock contention, directory ownership and mode `0700` outside the workspace. Leave `NODRAIL_STATE_DIR` unset for the private default |
| `recorder_timeout`, `invalid_ack`, `buffered` | Check SDK pending counts. An uncertain reply can follow an accepted write |
| `outbox_unavailable`, `outbox_full`, `outbox_expired`, `private_field_not_buffered` | Check directory permissions, capacity, age and declared field sharing. These require attention |
| `recorder_unavailable`, `recorder_rejected`, `endpoint_unavailable` | Verify executable access, the current recipe, queue status and the receiver variable in `nodrail explain` |

With one combined recipe, each SDK write checks the compiled engine and Python rules against the client's startup snapshot. For a separate precompiled `NODRAIL_RECIPE` and engine-only `NODRAIL_CONFIG`, the SDK keeps the Python rules loaded at startup and checks engine compatibility on writes. Restart the client to load new bindings. The guard prevents an old producer from silently writing to the new configuration. It does not replay rejected calls or preserve an unfinished span automatically.

The recorder cannot count callbacks never delivered to the SDK. Compare producer counts, SDK diagnostics and receiver data. A healthy queue alone cannot establish completeness.

## Verify

```sh
PYTHONPATH="$PWD/sdk/python" python3 -B -m unittest discover -s sdk/python/tests
READER="$(mktemp -d)/read"
go build -o "$READER" ./examples/claude-pilot
PYTHONPATH="$PWD/sdk/python" python3 -B sdk/python/tests/compact.py "$NODRAIL_BIN" "$READER"
PYTHONPATH="$PWD/sdk/python" python3 -B sdk/python/tests/hardening.py "$NODRAIL_BIN" "$READER"
```

The integration checks use temporary homes and loopback receivers with no live model calls.
