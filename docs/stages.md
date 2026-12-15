# The same work with one agent or several

In v1, a stage is a team-defined label on an observable piece of work. Each occurrence gets its own opaque reference. One agent can repeat a stage or delegate it. Nodrail never schedules the work or chooses when to retry.

## Declare how a stage starts

The [example YAML](../examples/stages/nodrail.yaml) includes these declarations.

```yaml
stages:
  implement:
    start: { agent: maker, tool: apply_patch }
  verify:
    start: { agent: tester, tool: RunTests, skill: run-tests }
  review:
    start: { agent: reviewer, skill: code-review }
  handoff: {}
```

Selectors are case-sensitive alternatives. Each matches one exact host identifier, without wildcards, regular expressions or shell command inspection. Replace the example names with those your host actually reports. Use at most 64 stages. Labels start with a lowercase letter and contain up to 63 lowercase letters, digits or underscores. Two labels cannot claim the same selector of the same kind. An empty declaration permits explicit starts only. Scripts may explicitly select any declared stage.

| Observation | Boundary and attribution |
|---|---|
| `SubagentStart` | Exact `agent_type` starts the stage. Its matching stop closes it and any accepted terminal receipt carries the reference. |
| `PreToolUse` | Exact `tool_name` labels that tool call through its matching post, including Claude Code failure posts. A directly mapped tool has its own occurrence even inside a mapped agent. |
| Claude Code `Skill` tool | Exact `tool_input.skill` takes precedence over a generic `tool: Skill` match. Only the tool interval is measured. |
| Claude Code typed slash command | A matching `UserPromptExpansion` with `expansion_type: slash_command` produces one `nodrail.skill.invoked` log. Expansion alone cannot establish duration or completion. |
| `nodrail record` | Set `stage` on a script `start`. The same attempt carries that stage on later receipts, checks, end and span. An explicit child inherits an open parent's stage unless it starts its own. |

The Claude Code adapter distinguishes [typed commands and the Skill tool](https://code.claude.com/docs/en/hooks#userpromptexpansion). The [Codex tool hook](https://learn.chatgpt.com/docs/hooks) can lack a child ID. A turn, shared role or single active child cannot prove ownership. An unmapped Claude Code tool can inherit a stage through an exact active child ID. Neither adapter assigns later unrelated tools by proximity. A skill that silently continues after the host call needs explicit boundaries to measure the full work. Script stage starts never set ambient session state.

## Try it locally

Run `make demo-stages` from `observe-core/`. The demo builds the CLI, feeds both examples through `nodrail record`, and decodes the resulting OTLP on loopback. No account or running collector is required. Run `make e2e-stages` for script edge cases and both packaged plugins. These tests invoke real commands with synthetic input.

Both examples use [one YAML recipe](../examples/stages/nodrail.yaml). Compare the [single-agent records](../examples/stages/single.jsonl) with the [delegated records](../examples/stages/multi.jsonl).

| Attempt | Phase | One agent | Delegated | Receipt | Test evidence |
|---|---|---|---|---|---|
| i1 | implement | engineer | maker | ready | |
| v1 | verify | engineer | tester | redo | fail |
| i2 | implement | engineer | maker | ready | |
| v2 | verify | engineer | tester | ready | pass |
| r1 | review | engineer | reviewer | ready | |

The first implementation reported readiness. The suite failed when checking that attempt. The second verification checked the revised implementation and passed. Both runs show one review. In the first run the implementer also reviewed the change. Actor labels alone cannot prove independent review.

## Start a stage from a script

Use the [dispatcher recipe](dispatchers.md) when a stage can be denied before launch, retried or resumed from a checkpoint.

Run `make build` in the repository root and set `NODRAIL_OTLP_ENDPOINT` to your own [receiver](operator.md#setup). This example uses `jq` to read the start response. The verdict is sample data. In a real workflow, send the reviewer's actual decision.

```sh
(
  set -e
  export NODRAIL_CONFIG="$PWD/examples/stages/nodrail.yaml"
  ctx=$(./nodrail stage start review --actor reviewer)
  NODRAIL_RUN=$(printf '%s' "$ctx" | jq -er '.context.run')
  NODRAIL_ATTEMPT=$(printf '%s' "$ctx" | jq -er '.context.attempt')
  export NODRAIL_RUN NODRAIL_ATTEMPT
  printf '%s\n' '{"verdict":"ready"}' | ./nodrail receipt assessment
  ./nodrail stage end review
  ./nodrail status --export
  ./nodrail flush
)
```

The start command takes a declared stage and an actor (`--actor` or `NODRAIL_ACTOR`). It uses `--run`, then `NODRAIL_RUN`, or generates a run ID. It creates a fresh attempt unless you supply `--attempt`. Keep the returned `context` local because it contains the original IDs. Use `--config FILE` after the command arguments to override `NODRAIL_CONFIG`.

For a local child, pass `--run "$NODRAIL_RUN" --parent "$NODRAIL_ATTEMPT"` to another start while the parent is open in the same state directory. For another machine, pass the start response's top-level `.traceparent` to the next start via `--traceparent` or `TRACEPARENT`. The child returns its own outgoing trace context. Choose one parent mechanism. An explicit parent flag overrides the environment defaults `NODRAIL_PARENT` and `TRACEPARENT`.

Both `receipt` and `stage end` require an open stage attempt identified by the two environment variables above or by `--run` and `--attempt`. Supply one JSON object matching a declared receipt source through stdin or `--data`. Prefer stdin to keep values out of the process list. A mismatched stage name or late receipt is rejected. Ending a stage records timing only. Each invocation generates a new event ID. Use `nodrail record` for retries with stable event IDs, independent evidence or explicit relationships.

## Instrument an existing skill or script

1. Start a root attempt for the work. Give each run a distinct ID. Reuse an event ID only when retrying delivery of the identical event.
2. When a visible stage begins, emit a child `start` with its own attempt ID, the root as `parent`, the actual `actor` and the declared `stage`. The optional `entered` record in this example feeds a separate customer-defined counter.
3. Attach receipts and checks to that attempt. Use the same ID through its `end`. Give a retry a new attempt ID and link it to the earlier attempt using `repeats`. Use `checks` to identify exactly which implementation a verification examined.
4. Close the root when the work finishes. Send the JSONL records as events occur. The example files use fixed times and IDs for reproducibility.

For example, after the root opens, a single agent can report an explicit boundary like this.

```json
{"op":"start","id":"e01","run":"single","at":"2026-01-01T00:00:01Z","attempt":"i1","parent":"work","actor":"engineer","stage":"implement"}
```

The recipe defines `phase`, `entered`, `assessment`, `suite` and both relationship names. Change them in YAML and the producer together. The producer can be a skill invoking the CLI or a wrapper around a real command. Host hooks still capture observable lifecycle and tool events. They cannot see an agent deciding silently to switch tasks.

For a real setup, follow [the operator guide](operator.md#setup) and send records from the same config and state directory. A matching exported work key groups script and native traces. It does not assert parentage. On another machine, pass an explicit `traceparent` from a start acknowledgement for trace continuity. A local attempt name cannot resolve a link against another machine's state.

## Read the results

If an open stage expires or is evicted for space, look for a `nodrail.stage.incomplete` log with the stage reference and `nodrail.incomplete` set to `expired` or `evicted`. The timestamp records when Nodrail noticed the loss. Finish time, duration and outcome remain unknown. Expiry runs during state operations such as a configured `flush`. An idle machine has no background timer. When a configuration or destination change retires an open stage, only the incomplete count carries over.

Group logs and spans by `nodrail.stage.ref` to follow one occurrence. Use `nodrail.stage` to group by label. `nodrail.stage.inherited=true` marks observations sharing an owner's occurrence. Count distinct references when computing entries. A direct tool and its owning agent can each start a separate occurrence. Stage labels are intentionally exported even when `projection.names` is false. Use non-sensitive labels.

Each example produces 24 logs and six spans, including the root. The counter `workflow.entries` counts phase entries, including retries. The counter `workflow.results` counts suite outcomes. For durations by stage, read the corresponding completed span and exclude inherited spans from the count. The declared counters still measure their configured sources. A hook match alone does not increment a script counter. Missing ends remain incomplete.

The demo sends synthetic receipts and evidence through the script route. Both retain script provenance. In production, have the test runner report the observed result separately from the agent's claim. A missing check is unknown. A team can decide downstream which checks count toward first-pass success.
