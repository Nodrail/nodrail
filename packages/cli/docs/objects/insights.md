# Insight

An insight is one measure over a declared binding's records, which the control plane computes: how many, how many were valid, the share of each verdict, how often work was redone, or the sum of a reported number, grouped by up to two reported fields. Denominators include missing, invalid and unsupported records, so a rate never hides the runs that reported nothing.

**Stability: grammar only** ([Stability tiers](README.md#stability-tiers)). The engine's contract compiler (`@nodrail/sdk`) reads it and checks it, but `nodrail plan` refuses it in `nodrail.yaml` in this release, so nothing enforces it yet. The examples below are checked with the engine's compiler, not with `plan`. Today, measure the same with a [saved query](queries.md) (`count`, `first_pass`, `sum(<path>)`).

- **Declared in:** the engine's contract grammar, under `insights:` (C09).

## Minimal example

```yaml grammar
shapes:
  qa-result:
    properties:
      verdict: { values: [pass, fail], role: verdict }
receipts:
  qa: { shape: qa-result }
insights:
  qa-pass-rate:
    source: { receipt: qa }
    measure: verdicts
```

## Full example

```yaml grammar
shapes:
  build-result:
    properties:
      verdict: { values: [done, blocked], role: verdict }
      area: { values: [api, web], report: true }
      cost: { type: integer, min: 0, unit: usd_cents, report: true }
receipts:
  builder: { shape: build-result }
insights:
  builder-rework:
    source: { receipt: builder }
    measure: rework
    group: [area]
  builder-cost:
    source: { receipt: builder }
    measure: sum
    path: cost
    group: [area, verdict]
```

## Fields

| Field                             | Type                                               | Default  | Meaning                                                                                                                              |
| --------------------------------- | -------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `insights.<name>`                 | object                                             | none     | One insight.                                                                                                                         |
| `insights.<name>.source.receipt`  | a receipt's name                                   | none     | Measure a receipt's records. One of `receipt`, `evidence` or `memory`.                                                               |
| `insights.<name>.source.evidence` | an evidence's name                                 | none     | Or an evidence's.                                                                                                                    |
| `insights.<name>.source.memory`   | a memory's name                                    | none     | Or a memory's.                                                                                                                       |
| `insights.<name>.measure`         | `count`, `validity`, `verdicts`, `rework` or `sum` | required | `validity`: the share of valid records. `verdicts` and `rework` read the shape's verdict role. `sum`: a reported number with a unit. |
| `insights.<name>.path`            | a path                                             | none     | With `sum`, and only with it: the number.                                                                                            |
| `insights.<name>.group[]`         | paths, at most 2                                   | `[]`     | Reported enums or booleans to group by.                                                                                              |

## How it is enforced

Not yet. The compiler checks each path against the source's shape and that it is reported.

## See also

- The engine's [contracts grammar](../../../sdk/docs/contracts.md#consumers-c01c10).
