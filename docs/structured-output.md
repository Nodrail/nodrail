# Structured receipts from a headless review

Use the team's existing reviewer to return one JSON object. The runner supplies a schema generated from the team's YAML, keeps the stage identity and submits the object. No second agent is needed. A script that already has the data can supply the same object directly.

## Inspect the contract offline

From the repository root, run the following commands.

```sh
make build
./nodrail schema review_result --config examples/structured/nodrail.yaml
make e2e-schema
```

`nodrail schema SOURCE [--config FILE]` reads a declared source and writes a single JSON Schema object to stdout. Set `NODRAIL_CONFIG` to omit the flag. This command works without a collector or a state directory. Redirect its output to a fresh file and check the exit code before invoking a host.

The [sample recipe](../examples/structured/nodrail.yaml) defines the decisions, fields, sharing rules, stage and counter. Change the recipe to use another team's vocabulary. The schema describes just the data object. Keep run, attempt and event identifiers under the runner's control.

- Every declared field appears in the sorted required list. Unknown keys are forbidden. Declared string enums constrain the host's answer.
- An optional field accepts JSON `null` in the generated schema. Nodrail treats absent and null optional fields as missing. Required nulls are invalid. Zero and false remain observations.
- The model sees field names and allowed values even for local fields. Only fields marked `share: export` pass into the projected data. The provider and runner can still see the original result. Keep secrets out of the contract and task.
- The schema covers shape and enums. Nodrail still checks payload size, numeric range, string byte length and stage identity at ingestion. A valid claim alone cannot establish that checks ran. Record independent evidence from the test script when the distinction matters.

## Try one host

[review.sh](../examples/structured/review.sh) is an example of code that belongs in a team's runner. It needs `jq`, a configured [collector](operator.md#setup) and an authenticated host. Each example invokes a model and can consume credits. Choose one.

```sh
task='Review this synthetic change. A typo was corrected. Checks passed. Report SHIP with no findings, verified true and a null category. Use one sentence for the summary.'
printf '%s\n' "$task" | sh examples/structured/review.sh codex gpt-6-luna
# Or use Claude Code
printf '%s\n' "$task" | sh examples/structured/review.sh claude haiku
```

The Codex path uses `--output-schema` and reads the final message file. Claude Code uses `--json-schema` and the runner extracts `.structured_output` from a successful JSON response. A host may exit successfully with only prose. The example fails that case, ends the stage and emits no decision. A declared `BLOCKED` result is a real decision and counts separately. A zero exit from the example means that the receipt and stage end were accepted locally. Read the verdict from the observation and check [delivery health](operator.md#check-instrumentation-health) separately.

Use a single producer for each logical receipt. When a runner submits the object, avoid also reporting it in a terminal hook. Interactive sessions can continue to use [stage hooks](stages.md). Generating a schema does not force interactive host output.

For a runner with retries, use `nodrail record` from the first submission with stable per-event IDs and the same original timestamps, run and attempt on retry. Its `record` line carries the object under `data`. This also supports evidence and event sources. The convenience `nodrail receipt` accepts only receipt sources and generates a new ID each time. A lost collector acknowledgement can still cause redelivery downstream. Deduplicate observations by event identity.

## Reproduce the receipt checks

`make e2e-schema` uses local fixtures and a loopback OTLP decoder. It starts no model. To verify previously collected synthetic results instead, set `NODRAIL_TEST_SCHEMA_RESULTS` to a directory of four raw JSON objects with nonempty, distinctive private summaries.

| File | Verdict | Blocking findings | Verified | Category |
|---|---|---:|---|---|
| clean.json | SHIP | 0 | true | null |
| fix.json | FIX-FIRST | 1 | true | correctness |
| debt.json | SHIP-WITH-DEBT | 0 | true | null |
| blocked.json | BLOCKED | 0 | false | environment |

The [test](../tests/schema_test.go) checks the projected body and counter for each result. A separate script submits the clean result under a different run and retries the same three events. Five decisions across five attempts should reach the receiver. Invalid submissions and replayed IDs should add none.
