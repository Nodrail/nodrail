# Inventory

Inventory labels describe a project for reports and the control plane's inventory: which team owns it, its cost centre, its product. You declare a [shape](shapes.md) whose properties are single values, and the project's values for them. Labels describe; they never grant a role, move billing or change a project's tenant.

**Stability: grammar only** ([Stability tiers](README.md#stability-tiers)). The engine's contract compiler (`@nodrail/sdk`) reads it and checks it, but `nodrail plan` refuses it in `nodrail.yaml` in this release, so nothing enforces it yet. The examples below are checked with the engine's compiler, not with `plan`.

- **Declared in:** the engine's contract grammar, under `inventory:` (S09).

## Minimal example

```yaml grammar
shapes:
  project-labels:
    properties:
      team: { values: [payments, growth], report: true }
inventory:
  shape: project-labels
  values: { team: payments }
```

## Full example

```yaml grammar
shapes:
  project-labels:
    properties:
      team: { values: [payments, growth], report: true }
      cost_centre: { values: [cc-100, cc-120], report: true }
      tier: { type: integer, min: 1, max: 3, report: true }
      customer_facing: { type: boolean, report: true }
inventory:
  shape: project-labels
  values:
    { team: payments, cost_centre: cc-120, tier: 1, customer_facing: true }
```

## Fields

| Field                      | Type                | Default  | Meaning                                                                       |
| -------------------------- | ------------------- | -------- | ----------------------------------------------------------------------------- |
| `inventory.shape`          | a shape's name      | required | The labels' shape. Each property must be a single value: no lists or objects. |
| `inventory.values.<label>` | a value of its type | required | The project's value for each label, checked against the shape when compiled.  |

## How it is enforced

Not yet. The compiler refuses a list or object label and a value the shape refuses.

## See also

- The engine's [contracts grammar](../../../sdk/docs/contracts.md#s09-inventory).
