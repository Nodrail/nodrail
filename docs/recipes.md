# Start with one measurement

Build the binary in the repository root with `go build -o ./nodrail ./cmd/nodrail`. Put it on your PATH or use its absolute path. From a new working directory run

```sh
nodrail init
nodrail validate
nodrail explain
```

The first command creates a private `nodrail.yaml` and refuses to overwrite an existing file.

```yaml
version: 1
project: workspace
modules: [execution]
```

Choose a project identifier with a lowercase initial letter and lowercase letters, digits or underscores after it. Validation and inspection work offline. To record a real command, point at your running OTLP/HTTP protobuf receiver. The [dispatcher guide](dispatchers.md) includes a loopback receiver.

```sh
export NODRAIL_CONFIG="$PWD/nodrail.yaml"
export NODRAIL_OTLP_ENDPOINT=http://127.0.0.1:4318
nodrail exec -- sh -c 'printf "hello\n"'
nodrail status
```

Expect a start, an end and one `nodrail.duration` histogram sample in milliseconds. Delivery is asynchronous. Status reports the local queue and counters. Check the receiver for the metric. The wrapper times the outer command and preserves its standard streams and exit code. It passes trace context to instrumented children. Its records exclude argv and stream contents. Invalid configuration or a missing endpoint prevents this wrapper from launching the command.

Leave `NODRAIL_STATE_DIR` unset for the default private store. For an isolated trial, use `export NODRAIL_STATE_DIR="$(mktemp -d)"` outside the project. An existing directory must be owned by your user, have mode `0700` and be outside `NODRAIL_ROOT`. A directory created with ordinary `mkdir` may have mode `0755` and fail with `state_unavailable`. Check for lock contention if permissions are already correct.

## Add a field when it becomes useful

With the [Python SDK](../sdk/python/README.md) installed, add this block to the starter and set `NODRAIL_BIN` to the absolute path of the matching binary. Keep `NODRAIL_CONFIG` absolute. Unset `NODRAIL_RECIPE` unless you deliberately use separate SDK and engine configurations. Drain the previous queue before editing the recipe. Validate the updated file with `nodrail validate`.

```yaml
observations:
  inventory.units:
    kind: counter
    from: weigh.output.units
    when: {args.mode: net}
    share: export
```

```python
import nodrail
client = nodrail.instrument()
assert client.enabled

@nodrail.observe("weigh")
def weigh(mode):
    return {"units": 23, "note": "internal"}

weigh("gross")
weigh("net")
print(client.diagnostics())
```

Both calls produce durations. Only the second adds 23 to the counter. Expect one `filtered` call and zero open callbacks. The recipe selects the numeric field explicitly. The note stays in the application. This shorthand creates one event source and one function rule. For multiple values from the same call, declare the event once and use `python.functions` to project the fields. See the [complete SDK example](../sdk/python/nodrail.yaml).

## Share declarations

A module is ordinary YAML. Import built-ins by name or local files using paths relative to the importing file. Here is a complete root recipe.

```yaml
version: 1
project: warehouse
modules:
  - {use: execution, with: {name: warehouse.elapsed, bounds: [25, 100, 500]}}
  - {use: ./quality.yaml, with: {labels: [accept, inspect]}}
  - codex
observations:
  lot: {kind: identity, env: LOT_ID}
  weigh: {kind: stage, start: {tool: Scale}}
```

Save this file beside it as `quality.yaml`.

```yaml
parameters: {labels: [pass, retry]}
modules:
  - use: receipts
    with:
      source: inspection
      field: grade
      values: ["{{...labels}}", unknown]
      name: warehouse.inspections
```

An explicit `inspection` receipt now accepts the three declared grades. The module opts the grade into export to count by grade. The lot key stays local. Hook modules require an installed host integration. Scripts must report the observations they can see. Declaring a receipt or a queue interval cannot discover an unreported decision.

| Bundled module | What it provides |
|---|---|
| [execution](../internal/config/modules/execution.yaml) | A duration histogram with configurable name and bounds |
| [claude-code](../internal/config/modules/claude-code.yaml) and [codex](../internal/config/modules/codex.yaml) | Enable the corresponding host adapter in the recipe |
| [usage](../internal/config/modules/usage.yaml) | One shared numeric event field and counter. Set source, field, name and unit |
| [receipts](../internal/config/modules/receipts.yaml) | A shared categorical receipt and counter. Supply source, field, values and name |
| [claude-agent-callback](../internal/config/modules/claude-agent-callback.yaml) | Pairs Claude Agent pre/post callbacks on tool-use ID for a Python function accepting a payload argument. The caller supplies the container, event and denial mappings, receipt parser and field names |

## Choose the declaration

| Kind | Result |
|---|---|
| `identity` | An environment-backed key. Use `share: export` only for identifiers safe to export |
| `stage` | A stage with an optional exact agent, tool or skill selector under `start` |
| `event`, `receipt`, `evidence` | A typed source. Use `fields` to define a shape or `shape` alone to reuse one |
| `counter`, `histogram` | A measure from a source or `source.field`, or from the built-in `@attempt` and [`@tool_failure`](operator.md#why-a-tool-call-failed). Use `by` for bounded labels, `unit` for units and `bounds` for histograms |
| `interval` | A Python SDK interval declared with actor, identity and ticket keys, start and end events, category, duration and handoff. The producer starts it and the consumer closes it |

A field can be a type, a list of allowed strings, or a full field mapping with `type`, `values`, `optional` and `share`. A source's share setting applies to fields that omit their own. Fields default to local. Numeric measurements and dimensions require explicit export. Inspect bundled module defaults before use. Receipt `bind` accepts a host and an `actors` map from literal prefix to exact actor names. Optional `aliases_to` writes the alias mapping to an extension field.

## Inspect, validate and deploy

- `nodrail explain` lists modules, the `projection` options, metrics, hosts, local and exported fields, and the destination variable name. It excludes environment values and callback constants.
- `nodrail config expand` emits the portable JSON recipe with the engine under `observe` and adapter sections alongside it. `--engine` emits only the engine configuration. The output includes literal settings, so keep secrets out of the recipe.
- Compact recipes accept the existing low-level declarations alongside kinds. Existing engine files and expanded bundles remain valid inputs. Use `extensions` for adapter-owned mappings. Only the root configures project, version, projection, revision, exporter and limits. Override the destination variable with `export: {otlp: MY_ENDPOINT}`.
- `parameters` is a mapping of typed defaults or a list of required names. `with` supplies inputs. A quoted `"{{name}}"` replaces an entire value or key. In a list `"{{...name}}"` inserts the elements of a list. No expression evaluation, shell execution, environment interpolation or remote import occurs.
- Imports stay under the root recipe directory, including through symlinks. Cycles, unknown inputs, conflicting declarations and invalid engine references fail validation. Limits include 64 imports, 12 import levels and 256 KiB per document and expanded recipe. Runtime callback paths still depend on the actual payload.
- For high-volume hooks, compile once during packaging. Store the expanded bundle at a stable location outside the live queue, and validate before switching. Follow [queue and configuration rotation guidance](operator.md) before changing an active deployment.

Use the [verification guide](verification.md) to compare expected events with recorded metrics.
