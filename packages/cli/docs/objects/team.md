# Team

A Team is the agents that work together in one session: which agent the session starts as (`entry`), who is on it (`members`), and who may start whom (`handoffs`). Handoffs are the only way work moves between members: a member may start exactly the members it hands off to, and no other. Declare a Team whenever a host should be set up with your agents; `plan` and `apply` need one to set up a host.

**Stability: preview.** It works and is tested, and may change in a minor release; the changelog says how. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** a resource file the project's [`resources`](project.md#fields) names, as a document with `kind: Team`. With more than one Team, the project's `team` says which one to start.
- **Written to:** the host's session settings: Claude Code's `"agent"` in `.claude/settings.json`, Codex's `.codex/config.toml`, Copilot's `copilot --agent <entry>`.
- **Enforced by:** rules the Team adds to the effective policy, after everything else (below).

## Minimal example

```yaml nodrail.yaml
kind: nodrail.project/v1
runtime: claude-code
resources: ./resources.yaml
imports:
  - "@nodrail/read-only"
```

```yaml resources.yaml
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: dev }
spec: { instructions: ./dev.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Team
metadata: { name: solo }
spec:
  members: [dev]
```

```markdown dev.md
Make the change you were asked for.
```

Without `entry`, the session is the person's own (named `main` in runs), and it may start any member.

## Full example

A lead that hands work to a builder, which hands it to QA; QA reports to nobody.

```yaml nodrail.yaml
kind: nodrail.project/v1
runtimes: [claude-code, codex]
team: delivery
resources: ./resources.yaml
imports:
  - "@nodrail/read-only"
```

```yaml resources.yaml
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: lead }
spec: { description: Plans and delegates., instructions: ./lead.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: builder }
spec: { description: Writes the code., instructions: ./builder.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: qa }
spec: { description: Tests the change., instructions: ./qa.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Team
metadata: { name: delivery }
spec:
  entry: lead
  members: [lead, builder, qa]
  handoffs:
    - { from: lead, to: builder }
    - { from: lead, to: qa }
    - { from: builder, to: qa }
```

```markdown lead.md
Split the work, start the builder, then QA.
```

```markdown builder.md
Write the code, then start QA.
```

```markdown qa.md
Run the tests and report what failed.
```

## Fields

| Field                  | Type                       | Default  | Meaning                                                                                                                                                                                                               |
| ---------------------- | -------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiVersion`           | `nodrail.com/v1alpha1`     | required | The resource format's version.                                                                                                                                                                                        |
| `kind`                 | `Team`                     | required | The resource's kind.                                                                                                                                                                                                  |
| `metadata.name`        | lowercase name, at most 63 | required | The Team's name, which the project's `team` names.                                                                                                                                                                    |
| `spec.entry`           | a member's name            | none     | The agent a session starts as. Without one, the session is the person's own (`main`) and may start any member.                                                                                                        |
| `spec.members[]`       | Agent names, 0 to 50       | required | The agents on the team. Each must be an [Agent](agent.md) the resources declare. With none (`members: []`), the team is the person's own sessions: `apply` installs the hook and the setup guard, and no agent files. |
| `spec.handoffs[]`      | list, at most 200          | `[]`     | Who may start whom. Nothing else may be started.                                                                                                                                                                      |
| `spec.handoffs[].from` | a member's name            | required | The agent that starts another.                                                                                                                                                                                        |
| `spec.handoffs[].to`   | a member's name            | required | The agent it may start.                                                                                                                                                                                               |

## How it is enforced

The Team adds deny and allow rules to the effective policy, after every other file, and deny wins, so no other file can widen them:

- each member may start the members it hands off to, and no other member, itself included. Agents that aren't on the team, such as a host's built-in ones, are left to the rest of the policy;
- no agent may write, edit or delete the setup: `.claude`, `.codex`, `.agents`, `.nodrail`, `nodrail.yaml`, `nodrail.lock.yaml`, and Copilot's places in `.github`;
- no agent may run `nodrail` or `nodrail-policy`, so none can lock and apply a setup it changed.

`apply` also lists every file the setup is made from in `.nodrail/protected.txt`, and the hook refuses any file tool or shell command that names one, whatever the rules allow. That guard reads the words of a command; it is not a sandbox ([playbooks](../playbooks.md#give-the-roles-to-your-agents-preview)).

## Commands

- `nodrail plan` and `apply` set up the Team's members and entry on each host.
- `nodrail status` shows what is set up and whether the hook enforces it.

## See also

- [Agent](agent.md), [Jobs](jobs.md) (a job starts an agent or a team headless).
