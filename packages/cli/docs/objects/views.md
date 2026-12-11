# View

A view is a table the control plane shows of one declared binding's records: the columns of a [receipt](receipts.md), an [evidence](evidence.md) or a [memory](memory.md), and the fields people may filter it by. It runs off the machine, so every path it names must be reported by the shape.

**Stability: grammar only** ([Stability tiers](README.md#stability-tiers)). The engine's contract compiler (`@nodrail/sdk`) reads it and checks it, but `nodrail plan` refuses it in `nodrail.yaml` in this release, so nothing enforces it yet. The examples below are checked with the engine's compiler, not with `plan`. Today, read your records with a [saved query](queries.md).

- **Declared in:** the engine's contract grammar, under `views:` (C05).

## Minimal example

```yaml grammar
shapes:
  qa-result:
    properties:
      verdict: { values: [pass, fail], role: verdict }
receipts:
  qa: { shape: qa-result }
views:
  qa-runs:
    source: { receipt: qa }
    columns: [verdict]
```

## Full example

```yaml grammar
shapes:
  review-result:
    properties:
      verdict: { values: [ship, fix-first], role: verdict }
      severity: { values: [low, high], report: true }
      blocking: { type: boolean, report: true }
      findings:
        role: findings
        report: true
        properties:
          blocker: { type: integer, min: 0 }
receipts:
  reviewer: { shape: review-result }
views:
  reviews:
    source: { receipt: reviewer }
    columns: [verdict, severity, findings.blocker]
    filters: [verdict, blocking]
```

## Fields

| Field                          | Type               | Default  | Meaning                                                             |
| ------------------------------ | ------------------ | -------- | ------------------------------------------------------------------- |
| `views.<name>`                 | object             | none     | One view.                                                           |
| `views.<name>.source.receipt`  | a receipt's name   | none     | Read a receipt's records. One of `receipt`, `evidence` or `memory`. |
| `views.<name>.source.evidence` | an evidence's name | none     | Or an evidence's.                                                   |
| `views.<name>.source.memory`   | a memory's name    | none     | Or a memory's.                                                      |
| `views.<name>.columns[]`       | paths, 1 to 20     | required | Reported scalar fields, one per column.                             |
| `views.<name>.filters[]`       | paths, at most 20  | `[]`     | Reported enums, booleans, dates or numbers people may filter by.    |

## How it is enforced

Not yet. The compiler checks that each path exists in the source's shape, is reported, and has a type a column or a filter can show.

## See also

- The engine's [contracts grammar](../../../sdk/docs/contracts.md#consumers-c01c10).
