# Receipt

A receipt is what an agent ends its work with: a `nodrail-receipt` YAML block at the end of its final message, typed by a [shape](shapes.md) you declare. The hook reads it when the agent's step ends, validates it against the shape, and records it as the step's record in the run. Gates wait for receipts, budgets add up their usage, queries group by their fields, and the control plane keeps what they share. Declare a receipt for every agent whose result another agent, a gate or a report depends on.

**Stability: preview.** It works and is tested, and may change in a minor release; the changelog says how. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** `nodrail.yaml`, under `receipts:`. An [Agent](agent.md) picks one with `spec.receipt`, or gets the receipt of its own name.
- **Written to:** a marked section at the end of the agent's generated file, telling it exactly what to end with, with an example validated against the shape.
- **Read by:** the hook, at `SubagentStop` (Claude Code, Codex) or `subagentStop` (Copilot); [gates](gates.md); [queries](queries.md).

## Minimal example

```yaml nodrail.yaml
kind: nodrail.project/v1
runtime: claude-code
resources: ./resources.yaml
imports:
  - "@nodrail/read-only"
shapes:
  qa-result:
    properties:
      verdict: { values: [pass, fail], role: verdict }
receipts:
  qa: { shape: qa-result }
```

```yaml resources.yaml
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: lead }
spec: { instructions: ./lead.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: qa }
spec: { instructions: ./qa.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Team
metadata: { name: checks }
spec:
  entry: lead
  members: [lead, qa]
  handoffs: [{ from: lead, to: qa }]
```

```markdown lead.md
Start QA once the change is ready.
```

```markdown qa.md
Run the tests.
```

The QA agent then ends its final message with:

````markdown
All 214 tests pass.

```nodrail-receipt
agent: qa
verdict: pass
```
````

## Full example

A receipt in the flat header form an older team already writes (`RECEIPT reviewer` and `key: value` lines), with aliases, picked by an Agent of another name.

```yaml nodrail.yaml
kind: nodrail.project/v1
runtime: claude-code
resources: ./resources.yaml
imports:
  - "@nodrail/read-only"
shapes:
  review-result:
    properties:
      verdict: { values: [ship, fix-first], role: verdict }
      issue: { type: string, max: 40, report: true, share: cloud }
receipts:
  review:
    shape: review-result
    format: header
    header:
      title: "RECEIPT {agent}"
      aliases: { result: verdict, ticket: issue }
      mode_prefix: true
```

```yaml resources.yaml
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: lead }
spec: { instructions: ./lead.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: critic }
spec: { instructions: ./critic.md, receipt: review }
---
apiVersion: nodrail.com/v1alpha1
kind: Team
metadata: { name: review }
spec:
  entry: lead
  members: [lead, critic]
  handoffs: [{ from: lead, to: critic }]
```

```markdown lead.md
Ask the critic to review the change.
```

```markdown critic.md
Review the change.
```

## Fields

| Field                                  | Type                     | Default           | Meaning                                                                                                                                |
| -------------------------------------- | ------------------------ | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `receipts.<name>`                      | object                   | none              | One receipt. An Agent of the same name ends with it unless its `spec.receipt` names another.                                           |
| `receipts.<name>.shape`                | a shape's name           | required          | The receipt's [shape](shapes.md). A shape with a `verdict` role lets gates ask for a verdict.                                          |
| `receipts.<name>.format`               | `fenced` or `header`     | `fenced`          | `fenced`: a final `nodrail-receipt` YAML block, nothing after it. `header`: the flat legacy form, a title line and `key: value` lines. |
| `receipts.<name>.header`               | object                   | none              | Only with `format: header`.                                                                                                            |
| `receipts.<name>.header.title`         | text ending in `{agent}` | `RECEIPT {agent}` | The title line, such as `RECEIPT reviewer`.                                                                                            |
| `receipts.<name>.header.aliases.<key>` | a property's name        | none              | A line's key read as that property (`result: verdict`).                                                                                |
| `receipts.<name>.header.mode_prefix`   | boolean                  | `false`           | Allow a mode word before the title line.                                                                                               |

## How it is enforced

- Only the last block, ending the final message, is read, at most 8 KiB; nothing is taken from prose. A missing or invalid receipt counts as no receipt, so a gate waiting for it stays unmet.
- A receipt is **agent-reported**: it proves the agent said it, not that the work was good. Gate on [evidence](evidence.md) when that matters.
- The run ledger keeps each receipt whole on the machine. A connected hook sends only what the shape shares; the control plane keeps only that.
- On Codex, only agents `spawn_agent` starts have steps, and only once their hooks are trusted in `/hooks`.

## Commands

- `nodrail contracts validate receipt:<name> <message.md>`: read a sample message as the hook does.
- `nodrail contracts render <agent>`: print the receipt section `apply` writes.
- `nodrail runs query --list 20`: the latest steps with their receipts.

## See also

- [Declared contracts](../contracts.md), [Receipts in runs](../../../sdk/docs/runs.md#receipts).
- [Recipes: receipts from Codex subagents](../recipes.md#receipts-from-codex-subagents).
