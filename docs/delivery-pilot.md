# Can a team reconstruct delivery outcomes from OTLP?

**Decision, 14 December 2026.** Keep the engine generic. Let the workflow runner report the structured results it already knows. Use native hooks for activity and diagnostics. Keep the team's definition of success in its own report. The runnable [delivery example](../examples/delivery/) uses synthetic data only. It never loads an installed team plugin, repository, database, account or model.

## What to change in the workflow

| Approach | What it preserves | What can go wrong |
|---|---|---|
| Keep plain terminal reports and install native hooks alone | Existing agent prompts and human reports | The adapter sees the lifecycle but does not recognize an arbitrary receipt format. Scripts can run outside the child lifecycle. |
| Require every agent to emit a terminal JSON receipt | Native attribution when the host exposes the final message | Changes every agent contract. A forwarded report or a script result may not reach that hook. A self-report cannot prove publication. |
| Export structured facts at the runner boundary | Existing human reports, script exit results, actual retry identity and the revision checked | Requires a small mapping where the runner dispatches and accepts results. The runner must preserve IDs across restarts. |

Use the third option for delivery reporting. Give each fact one reporting path. When both paths observe a stage, keep the activity trace separate from the authoritative outcome count. Deduplicating event IDs alone cannot merge two independent reporters.

1. At dispatch, persist the workflow run, attempt ID, stage, attempt number and immutable candidate revision. Reuse an existing dispatch ID if it is stable. A new execution gets a new attempt. A retry of the same observation keeps its original ID, timestamp and payload.
2. On return, map the runner's already parsed verdict into a declared receipt. Leave a missing or invalid verdict unknown. Preserve the existing text for humans in the team's system. A shell gate reports its observed result as evidence. A publishing step reports a separate confirmation tied to that candidate.
3. For each check, record exactly which build it examined at dispatch. A late review stays attached to that build even if the next build is already underway. The example uses explicit local links and a revision equality check. A local attempt ID cannot resolve across independent machines. For distributed jobs pass trace context and an explicit shared work and candidate identifier in the relevant records.
4. Send through `nodrail record` from a separate observer of the runner's persisted facts. Delivery or parsing errors must remain visible and must not affect the runner's decisions. Treat an admission acknowledgement as local acceptance. Reconcile eventual delivery independently. Do not send prompts, free-form output, secrets or the full ledger.
5. The consumer joins by identity and revision and deduplicates events. Compare its coverage with an independent manifest of dispatched work. An absent assignment can otherwise remove an issue from the denominator entirely.

For a runner with resumable state, first check whether it already stores the dispatch ID, revision at dispatch and the final parsed result. Add only missing facts if needed. The experiment does not require replacing an agent, moving execution into Nodrail, or putting a second receipt in an agent's answer.

## A concrete decision the data supports

A developer hands back a build. QA passes, the automated gate passes, then the reviewer requests fixes. The next build passes all three checks and is published. The first positive check, clean first build and eventual publication are three distinct questions. Here the answers are yes, no and yes.

The [fixture](../examples/delivery/fixture.py) defines ten scenarios, each repeated ten times. Half use a shared actor and half use separate actors. Gates and publication are script observations. Each group interleaves ten workflows with reused local attempt names. Ten isolated state directories share the same collector, with up to three producers running concurrently. This simulates actors and workflow clocks, without running model sessions.

| First build | Issues | Classification in the example consumer |
|---|---:|---|
| Clean | 20 | Matching candidate, gate and QA pass, reviewer ships. Ten have no publication. |
| Requires changes | 30 | A failed gate or explicit request for changes. Ten later recovered and published. Ten reviews arrived after a newer build. |
| Shippable with debt | 10 | Gate and QA pass, review permits debt. |
| Unknown | 20 | Ten missing review receipts and ten reviews of the wrong revision. |
| Environment failure | 10 | A verifier could not complete its evaluation. |
| Incomplete | 10 | Build started without a matching end. The cause cannot be inferred. |

Of the 100 synthetic issues, 80 had a positive earliest verifier, 10 had an environment result first and 10 had no check. Only 60 had a conclusive first-build assessment, of which 20 were clean. There were 120 build starts, 30 confirmed publications and 10 verified recoveries. These counts describe the fixture. They make no estimate of real team performance. The earliest-verifier comparison is illustrative and does not reproduce an existing ledger report.

The [reader](../examples/delivery/report.py) gets only the collector's exported telemetry. The test compares its result for every issue against the independent expected tuples after reconstruction. It also shuffles and duplicates logs. Removing checks or review spans yields zero clean builds. Removing publication records yields zero confirmed publications. Dropping every assignment makes the work list empty. This consumer rejects ambiguous repeated verifier decisions. A team with multiple evaluations of the same candidate must specify its own selection rule.

## Reproduce

From the repository root, use Go, Python 3, Docker and locally available images `otel/opentelemetry-collector-contrib:0.167.0` and `alpine:latest`. The harness disables image pulls. It mounts the packaged Linux binary and YAML read-only, writes temporary state to memory and gives the collector a temporary output directory. Both containers share an isolated network namespace with no external network.

```sh
make package
make e2e-delivery
```

The [recipe](../examples/delivery/nodrail.yaml) defines fields, relationships, stages, sources and a low-cardinality check counter. The [collector](../examples/delivery/collector.yaml) writes OTLP JSON locally. The exercise checks 2,040 logs, 670 spans and 110 gate measurements. The private sentinel must be absent from the collector output and the drained state files.

Separate tests cover synthetic native receipt formats for both adapters, abrupt writer and sender termination, and a simulated month of retention using a controlled clock. An acknowledged claim alone leaves a stage open. Killing the sender after the receiver reads a request can cause byte-identical redelivery. A counter-only report can therefore overcount. Use events with stable IDs for exact reconciliation within the retained history.

## Before a live pilot

Keep the existing workflow authoritative. In a separately approved integration, compare a sample of dispatches, revisions, checks, recoveries and publication outcomes with the existing records. Investigate every unexpected positive and every missing issue. Test both plugins together in a disposable host profile and confirm the existing decisions are unchanged when telemetry is unavailable. Actual plugin coexistence, live host message delivery, remote storage queries, long-running resource usage and cross-machine delivery remain unverified by this exercise.
