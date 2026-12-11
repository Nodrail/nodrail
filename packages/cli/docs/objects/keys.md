# Key

A key is a value your team groups and limits its runs by: the issue a run works on, a customer, a release train. Nothing is built in: you name each key, list where its value comes from (an environment variable, a field of a dispatch's brief, or the branch name), what a value must look like, and whether it may leave the machine. Each run pins its keys' values in its ledger. Then `nodrail runs --key issue=ENG-123` lists a ticket's runs, a [run limit](run-limits.md) `per: key.issue` keeps one session per ticket, a [gate](gates.md) `requires: [{ query: shipped, per: key.issue }]` waits for a ship on this run's ticket, [evidence](evidence.md) `subject: key.issue` records a result such as an approval for it, a [job](jobs.md) sets the key from its event, and spend and PR outcomes add up by it.

**Stability: preview.** It works and is tested, and may change in a minor release; the changelog says how. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** `nodrail.yaml`, under `keys:` (or a rule file's `contracts` entry, for a policy used without a project). At most 16.
- **Read by:** the hook, before each call (environment and branch) and after each dispatch (brief).
- **Shared:** only a key declared `share: cloud` ever leaves the machine.

## Minimal example

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
keys:
  issue:
    from: [env:NODRAIL_ISSUE, "branch:([A-Z][A-Z0-9]+-\\d+)"]
```

## Full example

An issue key read from the person's environment, a dispatch's brief or the branch, checked by a pattern and shared with the control plane; and a customer key that stays on the machine.

```yaml nodrail.yaml
kind: nodrail.project/v1
runtime: claude-code
resources: ./resources.yaml
imports:
  - "@nodrail/read-only"
shapes:
  work-brief:
    properties:
      issue: { type: string, max: 40, report: true }
keys:
  issue:
    from: [env:NODRAIL_ISSUE, brief:issue, "branch:([A-Z][A-Z0-9]+-\\d+)"]
    pattern: "[A-Z][A-Z0-9]+-\\d+"
    share: cloud
  customer:
    from: [env:NODRAIL_CUSTOMER]
    share: local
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
spec: { instructions: ./dev.md, brief: work-brief }
---
apiVersion: nodrail.com/v1alpha1
kind: Team
metadata: { name: delivery }
spec:
  entry: lead
  members: [lead, dev]
  handoffs: [{ from: lead, to: dev }]
```

```markdown lead.md
Start dev with the issue it works on.
```

```markdown dev.md
Fix the issue in your brief.
```

## Fields

| Field                 | Type                            | Default  | Meaning                                                                                                                                                                                                                                                                                                                                                      |
| --------------------- | ------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `keys.<name>`         | object                          | none     | One key: a lowercase letter, then lowercase letters, digits and `_`, at most 32 characters. Read as `key.<name>` everywhere.                                                                                                                                                                                                                                 |
| `keys.<name>.from[]`  | 1 to 8 sources, tried in order  | required | `env:<VARIABLE>`: an environment variable of the hook. `brief:<field>`: a field of a dispatch's validated brief, which some brief must declare as a reported, unclassified scalar. `branch:<expression>`: the current branch, read with a regular expression that has exactly one capture group, the value. The first source that yields a valid value wins. |
| `keys.<name>.pattern` | regular expression, at most 200 | none     | What a value must match, whole, whatever its source.                                                                                                                                                                                                                                                                                                         |
| `keys.<name>.share`   | `local` or `cloud`              | `local`  | `cloud` lets the value leave the machine: to a connected control plane, to telemetry spans, and with PR outcomes.                                                                                                                                                                                                                                            |

A value is a letter or digit, then letters, digits and `_ . : # @ + -`, at most 128 characters, compared exactly; anything else is ignored with a warning, never cut or fixed. Expressions use a narrow grammar so a match on any branch takes well under a millisecond: no repeated groups, backreferences or lookarounds.

## How it is enforced

Each key's value is pinned in the run's ledger as a `run.key` event, so a run doesn't change value halfway: to work on another value, start another run (`NODRAIL_RUN`). The control plane keeps only the keys its live policy declares `share: cloud`, whatever a hook sends. A key read from the branch leaves inside the branch name whatever its `share`, because connected hooks send the run's key, `<repo>/<branch>`.

## Commands

- `nodrail runs --key issue=ENG-123`: a key's runs.
- `nodrail runs query <name>` and MCP `query_steps` with `group_by: key.issue`.

## See also

- [Keys](../../../sdk/docs/runs.md#keys), [Recipes: group runs by a ticket key](../recipes.md#group-runs-by-a-ticket-key).
