# Synthetic input pack

All files here are data for the future tests. No account data, captured sessions or implementation code are included. The YAML is a proposed new contract. Do not feed it to a production installation. Each JSONL line in a native fixture represents a separate hook process. Script JSONL may be streamed or sent one line at a time.

## Test environment

Use a fresh private state directory and fake clock for each case. The test owns a real clean temporary root. Replace the native fixture placeholder `/demo` in the cwd field with that absolute root before running packaged commands. Leave transcript and tool contents untouched. They are data-leak sentinels. Set the following in the harness, never in the application by default.

| Environment | Synthetic value |
| --- | --- |
| NODRAIL_ROOT | Absolute temporary project root |
| NODRAIL_CONFIG | Absolute path to nodrail.yaml, or warehouse.yaml for the alternative |
| NODRAIL_STATE_DIR | Unique private temporary directory |
| NODRAIL_OTLP_ENDPOINT | HTTP base of a loopback-only ephemeral OTLP test receiver |
| SAMPLE_WORK | demo-42 |
| SAMPLE_PRIVATE | CANARY_PRIVATE |
| SAMPLE_REV | sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa |

No bearer token is needed. The planned integration tests will compare the decoded wire values to [expected.json](expected.json). Labels there denote logical input identities. Map them to opaque exported references using acknowledgements, normalized role/ordering or injected test identifiers. Never add raw IDs to production telemetry just to simplify an assertion.

## Cases and independent arithmetic

| Files | How to run | Expected proof |
| --- | --- | --- |
| [nodrail.yaml](nodrail.yaml), [script.jsonl](script.jsonl) | Send 15 lines in order to record, then drain. | One trace, five matched attempt spans. Two simultaneous makers are siblings. The later check from probe1 points to a, never b. Attempt c is linked to a independently of its parent. |
| [warehouse.yaml](warehouse.yaml), [warehouse.jsonl](warehouse.jsonl) | Switch projects and fresh state, keep the same binary. | Three logs, one span, one mass reading of 2 kg tagged intact. No actor name when names are disabled. The address never leaves. |
| [claude-code.jsonl](claude-code.jsonl), [codex.jsonl](codex.jsonl) | Use main YAML separately for each. Feed seven calls per host. For deterministic unit tests assign arrival offsets 0, 100, 150, 200, 400, 450 and 500 ms. | Seven lifecycle logs plus one receipt from a valid final block, one session span, one child span and one tool span per host. Child duration 300 ms. Claude tool includes explicit child identity. Codex tool is contained in the session with unknown direct caller. |
| [dangling.jsonl](dangling.jsonl) | Main YAML, clean run. | A valid evidence observation with a missing target. One unresolved relation on its log, no fabricated span link. |
| [invalid.jsonl](invalid.jsonl) | Treat each line independently. | Seven rejects in order for invalid enum, wrong numeric type, undeclared property, unknown relation, self-parent, invalid propagated context and undeclared source. No business measurements. |

For script.jsonl, the five durations in ascending order are 30, 150, 200, 300 and 900 ms. Sum 1580. Bucket limits 100, 500 and 1000 give counts 1, 3, 1, 0 including overflow. The three claim values are 3, 0 and 1, sum 4. Limits 0, 1, 3 give counts 1, 1, 1, 0. Grouping by decision yields two ready and one redo. The independent effort reading is 17. A count of zero in a histogram bucket is different from a missing data point.

For native binaries use actual arrival times and assert durations match the emitted event boundaries within their clock resolution. The fixed 300 ms expectation applies to fake-clock tests only. Automatic flush may divide deltas across requests. Combine per series before comparing totals. Fixtures assume a healthy receiver with no redelivery.

## What the receiving team adds

Generate adverse cases described in 07 during implementation. Include a delayed native stop after another concurrent start, consecutive turns by one child, no final block, unsupported handback, empty internal agent type, malicious duplicated JSON fields, configuration changes in flight, unknown provenance, cross-project key reuse and late checks. Use temporary files and loopback. Keep the approved live Codex test independent from this corpus.
