# Gate

A gate holds a call back until something already happened in the same run: "don't push until the reviewer said ship, after the last code change", or "don't deploy until the tests passed on this exact revision". It matches calls exactly as a rule does, and instead of an `effect` it has `requires`: each requirement names an agent whose last finished step must have ended with a receipt that qualifies, or an [evidence](evidence.md) that must hold. An unmet gate denies, with a reason that says what is missing, so the agent can get it done and try again. A met gate allows nothing by itself: the rules still decide.

**Stability: stable** for requirements on receipts; a requirement on [evidence](evidence.md) is preview. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** a rule file, as an entry with `gate:` (engine level 3; `where` needs 4, `evidence` needs 5, a requirement with only `where` needs 7).
- **Read by:** the hook, with the run's history from the run ledger (`.git/nodrail/runs/`), or the control plane for a connected or plugin-only host.

## Minimal example

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - ./policies/review.yaml
```

```yaml policies/review.yaml
- required_engine_version: 3
- rule: Push branches
  command: { prefix: git push }
  effect: allow
- gate: Review before a push
  command: { prefix: git push }
  requires:
    - { agent: reviewer, verdict: ship, since: [dev] }
```

## Full example

QA and a reviewer must both accept the work after the builders' last change, and the reviewer must have found no blocker. The receipt contract makes the verdict and the findings typed values.

```yaml nodrail.yaml
kind: nodrail.project/v1
runtime: claude-code
resources: ./resources.yaml
imports:
  - "@nodrail/read-only"
  - ./policies/review.yaml
shapes:
  qa-result:
    properties:
      verdict: { values: [pass, fail], role: verdict }
  review-result:
    properties:
      verdict: { values: [ship, ship-with-debt, fix-first], role: verdict }
      findings:
        role: findings
        report: true
        properties:
          blocker: { type: integer, min: 0 }
receipts:
  qa: { shape: qa-result }
  reviewer: { shape: review-result }
```

```yaml resources.yaml
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: lead }
spec: { instructions: ./lead.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: dev }
spec: { instructions: ./dev.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: qa }
spec: { instructions: ./qa.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: reviewer }
spec: { instructions: ./reviewer.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Team
metadata: { name: delivery }
spec:
  entry: lead
  members: [lead, dev, qa, reviewer]
  handoffs:
    - { from: lead, to: dev }
    - { from: lead, to: qa }
    - { from: lead, to: reviewer }
```

```markdown lead.md
Have dev make the change, then QA test it and the reviewer review it.
```

```markdown dev.md
Make the change.
```

```markdown qa.md
Run the tests and report pass or fail.
```

```markdown reviewer.md
Review the diff and report your verdict and findings.
```

```yaml policies/review.yaml
- required_engine_version: 4
- list: builders
  items: [dev]
- rule: Push branches
  command: { prefix: git push origin }
  effect: allow
- gate: Tested and reviewed before a push
  id: reviewed-push
  command: { prefix: git push }
  requires:
    - { agent: qa, verdict: pass, since: { list: builders } }
    - agent: reviewer
      verdict: [ship, ship-with-debt]
      since: { list: builders }
      where: { findings.blocker: 0 }
  otherwise: deny
```

## Fields

A gate takes every matching field of a [rule](rules.md#rule) (`tool`, `operation`, `resource`, `command`, `condition`, `where`, `agent`, `installation`, `expires`, `tags`) and the fields [every entry](rules.md#every-entry) has, but no `effect`. Then:

| Field                     | Type                                                        | Default                            | Meaning                                                                                                                                                                                           |
| ------------------------- | ----------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gate`                    | text, at most 200                                           | required                           | The gate's unique name.                                                                                                                                                                           |
| `requires[]`              | list, 1 to 20                                               | required                           | Requirements, all of which must be met.                                                                                                                                                           |
| `requires[].agent`        | an agent's name                                             | required for a receipt requirement | The agent whose last finished step must qualify.                                                                                                                                                  |
| `requires[].verdict`      | a verdict, or a list of up to 20                            | none                               | Any of these verdicts meets it: the value of the receipt's `role: verdict` property. Optional with a declared receipt, whose `where` can decide alone.                                            |
| `requires[].since`        | an agent, a list of agents, or `{ list: <name> }`           | the whole run                      | The step must have started and finished after these agents' latest work, and after any change by an agent the gate doesn't wait for. Without it, any time in the run counts.                      |
| `requires[].since.list`   | a list's name                                               | none                               | The agents, from a `list` entry.                                                                                                                                                                  |
| `requires[].where.<path>` | a value, `{ min, max }` or `{ in: [...] }`                  | none                               | Conditions on the receipt's own values (level 4), or on the evidence's. `findings.blocker: 0`, `status: passed`.                                                                                  |
| `requires[].evidence`     | an evidence's name                                          | none                               | Instead of `agent`: the latest [evidence](evidence.md) about this revision must be valid and meet `where` (level 5).                                                                              |
| `requires[].authority`    | `agent-reported`, `runtime-observed`, `externally-verified` | `agent-reported` for receipts      | The least trusted producer that counts. Required with `evidence`. A receipt is `agent-reported`; a local check is `runtime-observed`; CI evidence checked by a verifier is `externally-verified`. |
| `requires[].subject`      | `revision`                                                  | none                               | Only a step or evidence about the current revision of the work (commit plus changes) counts.                                                                                                      |
| `otherwise`               | `deny`                                                      | `deny`                             | What happens while a requirement is unmet. `deny` is the only value.                                                                                                                              |

## How it is enforced

1. **It never allows.** Met, it adds nothing; unmet, it denies as a matching deny rule would.
2. **No history means unmet**: no run, no finished step, no valid receipt, a verdict not listed.
3. **The latest step decides.** A later failing step closes a gate an earlier one opened.
4. **The step must cover all the work.** A change by any other agent after the step started (a file edit, a shell command that isn't a look-around) undoes it.

Receipts are agent-reported: a gate on one proves the step reported a verdict, not that the work was good. For a gate that must hold against the agent itself, require `externally-verified` evidence from CI.

## Commands

- `nodrail contracts explain <gate>`: what a gate waits for and what satisfies each requirement.
- `nodrail policy test <rules> --cases <file>`: test a gate against recorded runs.
- `nodrail policy runs show <run>`: the run's steps and receipts as the hook recorded them.

## See also

- [Gates](../../../sdk/docs/runs.md#gates) and [what counts as a change](../../../sdk/docs/runs.md#what-counts-as-a-change).
- [Receipts](receipts.md), [Evidence](evidence.md), [Recipes: a gate on your own receipt fields](../recipes.md#a-gate-on-your-own-receipt-fields).
