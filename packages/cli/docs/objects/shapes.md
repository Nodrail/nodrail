# Shape

A shape is the type of a piece of your own data: the receipt an agent ends with, the brief it is started with, a tool's arguments or result, a check's result. Nodrail has no built-in fields: you name each property, give it a type, bounds, allowed values and instructions (`for`), and say which property is the verdict or the findings (`role`), what may be reported and what may leave the machine. Every other object that carries data points at a shape by name: [receipts](receipts.md), an [Agent's brief](agent.md), a [connection's](connections.md) `input` and `output`, [evidence](evidence.md).

**Stability: preview.** It works and is tested, and may change in a minor release; the changelog says how. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** `nodrail.yaml`, under `shapes:`, the one registry (dialect 1). At most 128 per project, imports included.
- **Pinned by:** the lock, which records each shape's contract and projection digests (below).
- **Read by:** the hook and the engine, which validate values against the resolved shape; the control plane, which keeps only what a shape shares.

## Minimal example

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
shapes:
  qa-result:
    properties:
      verdict: { values: [pass, fail], role: verdict }
```

## Full example

A base shape and one that extends it, with typed, bounded, reported, shared and classified properties.

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
shapes:
  result-base:
    for: What every agent ends its work with.
    properties:
      verdict: { values: [done, partial, blocked], role: verdict }
      issue: { type: string, max: 100, for: "Issue id from the brief, or none" }
      lesson:
        {
          type: string,
          max: 300,
          optional: true,
          share: cloud,
          for: "A lesson worth keeping",
        }
  reviewer-result:
    extends: result-base
    share: cloud
    properties:
      verdict: { values: [ship, ship-with-debt, fix-first], role: verdict }
      findings:
        role: findings
        report: true
        properties:
          blocker: { type: integer, min: 0 }
          major: { type: integer, min: 0 }
      files:
        {
          type: list,
          of: { type: string, max: 200 },
          max: 20,
          optional: true,
          share: local,
        }
      reviewed_on: { type: date, optional: true }
      cost: { type: number, min: 0, unit: usd_cents, optional: true }
      token: { type: string, max: 64, optional: true, classification: secret }
receipts:
  reviewer: { shape: reviewer-result }
```

## Fields

| Field                                                       | Type                                                               | Default                                      | Meaning                                                                                                                                                                                      |
| ----------------------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shapes.<name>`                                             | object                                                             | none                                         | One shape: a lowercase name with digits and `-`, starting with a letter.                                                                                                                     |
| `shapes.<name>.properties.<property>`                       | object                                                             | required                                     | Its properties, at least one; lowercase names with digits and `_`. At most 64 in the resolved shape, nested ones included, and 4 levels deep.                                                |
| `shapes.<name>.extends`                                     | a shape's name                                                     | none                                         | A parent shape, one level deep. The child's properties replace the parent's by name; none can be removed.                                                                                    |
| `shapes.<name>.for`                                         | text, at most 500                                                  | none                                         | What the shape is for, shown to agents.                                                                                                                                                      |
| `shapes.<name>.share`                                       | `local` or `cloud`                                                 | per property                                 | What each property that says no `share` of its own takes.                                                                                                                                    |
| `shapes.<name>.properties.<property>.type`                  | `string`, `integer`, `number`, `boolean`, `date`, `list`, `object` | from the keys                                | The type. `values` implies an enum, `properties` an object, `of` a list; give `type` only otherwise.                                                                                         |
| `shapes.<name>.properties.<property>.values[]`              | 1 to 50 distinct values of `a-z`, `0-9`, `_`, `.`, `-`             | none                                         | An enum: exactly one of these.                                                                                                                                                               |
| `shapes.<name>.properties.<property>.properties.<property>` | a property                                                         | none                                         | An object's properties, declared the same way.                                                                                                                                               |
| `shapes.<name>.properties.<property>.of`                    | a property                                                         | none                                         | A list's item. A list of lists is refused.                                                                                                                                                   |
| `shapes.<name>.properties.<property>.min`                   | number, or a quoted `YYYY-MM-DD`                                   | none                                         | The least value (numbers, dates), length (strings) or items (lists).                                                                                                                         |
| `shapes.<name>.properties.<property>.max`                   | number, or a quoted `YYYY-MM-DD`                                   | 1000 for strings, 50 for lists               | The most.                                                                                                                                                                                    |
| `shapes.<name>.properties.<property>.unit`                  | lowercase unit, such as `usd_cents`, `ms`, `tokens`                | none                                         | A number's unit; only equal units are compatible.                                                                                                                                            |
| `shapes.<name>.properties.<property>.optional`              | boolean                                                            | `false`                                      | Whether the property may be left out.                                                                                                                                                        |
| `shapes.<name>.properties.<property>.for`                   | text, at most 500                                                  | none                                         | Instructions for whoever writes the value, written into the agent's file. Part of the digest; never uploaded unless the property is reported.                                                |
| `shapes.<name>.properties.<property>.role`                  | `verdict`, `findings`, `usage` or `kind`                           | none                                         | Which top-level property holds the verdict (an enum), the findings (counts or categories), the usage (`tokens`, `usd`), or a memory record's kind. At most once per shape.                   |
| `shapes.<name>.properties.<property>.report`                | boolean                                                            | `false`                                      | Put the property in the reporting projection that views, insights, notifications and run limits `per: brief.<field>` read. The verdict and usage roles are reported unless they say `false`. |
| `shapes.<name>.properties.<property>.classification`        | `secret` or `pii`                                                  | none                                         | A classified value never leaves the machine and never appears in errors or records, whatever `share` or `report` says.                                                                       |
| `shapes.<name>.properties.<property>.share`                 | `local` or `cloud`                                                 | text stays local; every other type is shared | Whether the value may leave the machine at all. Shared text is redacted and capped at 500 characters.                                                                                        |

### In `nodrail.lock.yaml` (`contracts:`)

`nodrail policy lock` writes these; you never edit them.

| Field                      | Type       | Meaning                                                                                             |
| -------------------------- | ---------- | --------------------------------------------------------------------------------------------------- |
| `dialect`                  | `1`        | The grammar's version.                                                                              |
| `digest`                   | `sha256:…` | The digest of every contract in the project.                                                        |
| `shapes.<name>.contract`   | `sha256:…` | The resolved shape's digest: any change to a type, bound, value, role, `for` or `share` changes it. |
| `shapes.<name>.projection` | `sha256:…` | The digest of what the shape reports.                                                               |

### Contract test cases

The engine's contract compiler also reads test cases (C06): a value, the binding or shape it is checked against, and the outcome expected. `nodrail contracts test --cases <file>` runs a file of them against the project, offline; `@nodrail/sdk`'s `compileContracts({ cases })` runs them too, side-effect free. See [the command](../contracts.md#nodrail-contracts-test---cases-file).

| Field        | Type                                                     | Meaning                                                |
| ------------ | -------------------------------------------------------- | ------------------------------------------------------ |
| `name`       | text, at most 120                                        | The case's name.                                       |
| `target`     | a binding, such as `receipt:reviewer`, or `shape:<name>` | What the value is checked against.                     |
| `value`      | any                                                      | The value.                                             |
| `expect`     | `valid` or `invalid`                                     | The outcome expected.                                  |
| `issues[]`   | `path: code`, at most 20                                 | For `invalid`: each issue expected.                    |
| `projection` | any                                                      | For `valid`: the reporting projection it must produce. |

## How it is enforced

The engine resolves each shape (`extends` merged), checks it against the limits, and validates values strictly: a key the shape doesn't declare is an error, never ignored. Errors name a path and a code, never the value. When a shape changes, `nodrail policy lock` and `plan` classify each change as **breaking**, **disclosure** (a field newly reported), **unknown** or **compatible**, so a review sees what the change does.

## Commands

- `nodrail contracts validate shape:<name> <file>`: check a sample value.
- `nodrail contracts explain <binding>`: what a binding asks for, reports and withholds, and who reads it.
- `nodrail policy lock`: pin the shapes and classify changes.

## See also

- [Declared contracts](../contracts.md) and the engine's [contracts grammar](../../../sdk/docs/contracts.md): types, roles, limits, digests and what leaves the machine.
- [Recipes: share reasons and lessons, nothing else](../recipes.md#share-reasons-and-lessons-nothing-else).
