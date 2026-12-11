# Agent

An Agent is one coding agent your team runs: its name, when the host should hand it work, its instructions, its skills, its model, the tools the host offers it, and the data it starts with (a brief) and ends with (a receipt). `nodrail apply` writes it into each host's own agent file, and the policy hook judges every call it makes by its name. Declare one Agent per role your agents play, such as `dev`, `qa` or `reviewer`, and group them in a [Team](team.md).

**Stability: preview.** It works and is tested, and may change in a minor release; the changelog says how. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** a resource file the project's [`resources`](project.md#fields) names, as a document with `kind: Agent`.
- **Written to:** `.claude/agents/<name>.md` (Claude Code), `.codex/agents/<name>.toml` or the entry agent's `.codex/config.toml` (Codex), `.github/agents/<name>.agent.md` (Copilot).
- **Read by:** the hook, which names each call by the agent that made it; rules' `agent`, gates' `requires`, budgets' `step_agent`.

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
spec:
  description: Makes code changes for an issue.
  instructions: ./dev.md
---
apiVersion: nodrail.com/v1alpha1
kind: Team
metadata: { name: solo }
spec:
  entry: dev
  members: [dev]
```

```markdown dev.md
Make the change the issue asks for, run the tests, and say what you changed.
```

## Full example

A reviewer with a skill, a model, host-native tool limits, the brief it is started with and the receipt it ends with.

```yaml nodrail.yaml
kind: nodrail.project/v1
runtime: claude-code
resources: ./resources.yaml
imports:
  - "@nodrail/read-only"
shapes:
  review-brief:
    properties:
      issue:
        { type: string, max: 40, report: true, for: "The issue being reviewed" }
  review-result:
    properties:
      verdict: { values: [ship, fix-first], role: verdict }
      findings:
        role: findings
        report: true
        properties:
          blocker: { type: integer, min: 0 }
          major: { type: integer, min: 0 }
receipts:
  reviewer: { shape: review-result }
```

```yaml resources.yaml
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: lead }
spec:
  description: Plans the work and asks for reviews.
  instructions: ./lead.md
---
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: reviewer }
spec:
  description: Reviews a change before it is pushed. Use after every code change.
  instructions: ./reviewer.md
  skills: [./skills/checklist]
  model: sonnet
  effort: high
  maxTurns: 40
  tools: [Read, Grep, Glob, "Bash(git diff *)"]
  disallowedTools: [WebFetch]
  brief: review-brief
  receipt: reviewer
---
apiVersion: nodrail.com/v1alpha1
kind: Team
metadata: { name: review }
spec:
  entry: lead
  members: [lead, reviewer]
  handoffs:
    - { from: lead, to: reviewer }
```

```markdown lead.md
Plan the work, then start the reviewer with the issue it reviews.
```

```markdown reviewer.md
Review the diff against the checklist skill. Be specific about each finding.
```

```markdown skills/checklist/SKILL.md
---
name: checklist
description: What to check in every review.
---

Check tests, error handling and naming.
```

An Agent can also be read `from` a host agent file you keep editing where it lives:

```yaml resources
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: reviewer }
spec:
  from: { path: ./agents/reviewer.md, format: claude-agent/v1 }
  effort: low
```

## Fields

| Field                             | Type                                                    | Default        | Meaning                                                                                                                                                                                                                                  |
| --------------------------------- | ------------------------------------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiVersion`                      | `nodrail.com/v1alpha1`                                  | required       | The resource format's version.                                                                                                                                                                                                           |
| `kind`                            | `Agent`                                                 | required       | The resource's kind.                                                                                                                                                                                                                     |
| `metadata.name`                   | lowercase letters, digits, `-` and `_`, at most 63      | required       | The agent's one name: on the host, in rules, in runs and in receipts. `main` is the session's own name and can't be used when the Team has no `entry`.                                                                                   |
| `spec.description`                | text, at most 1000                                      | none           | When the host should hand it work. Hosts show it to the model that chooses an agent.                                                                                                                                                     |
| `spec.instructions`               | `./` path to a `.md` file                               | none           | Its own instructions, the body of the host's agent file. Read from the resource file's folder.                                                                                                                                           |
| `spec.skills[]`                   | `./` paths to folders, at most 20                       | `[]`           | [Skills](skill.md): folders that each hold a `SKILL.md`, copied into the host's skills folder.                                                                                                                                           |
| `spec.model`                      | text, at most 100                                       | host's default | The model, as the host names it (`sonnet`, `opus`, a full model name). A Claude model is left out on Codex, and `plan` says so.                                                                                                          |
| `spec.effort`                     | `low`, `medium`, `high`, `xhigh` or `max`               | host's default | How hard it thinks: Claude Code's `effort`, Codex's `model_reasoning_effort`.                                                                                                                                                            |
| `spec.maxTurns`                   | whole number, 1 to 10000                                | host's default | The most turns it takes before it stops: Claude Code's `maxTurns`. Codex and Copilot have no per-agent turn limit, so `plan` says it isn't set there. A host-native limit: the hook, its budgets and loop guards still judge every call. |
| `spec.tools[]`                    | host tool names, at most 100                            | every tool     | The only tools the host offers it, such as `Read` or `Bash(git diff *)`. A host-native limit, not enforcement: the hook still judges every call.                                                                                         |
| `spec.disallowedTools[]`          | host tool names, at most 100                            | none           | Tools the host never offers it.                                                                                                                                                                                                          |
| `spec.from`                       | object                                                  | none           | A host agent file the rest is read from, each time `plan` runs. A field set in the Agent wins over the file's.                                                                                                                           |
| `spec.from.path`                  | `./` path                                               | required       | The file, inside the project and never where `apply` writes.                                                                                                                                                                             |
| `spec.from.format`                | `claude-agent/v1`, `codex-agent/v1`, `copilot-agent/v1` | required       | The file's host format.                                                                                                                                                                                                                  |
| `spec.receipt`                    | a receipt's name                                        | its own name   | The [receipt](receipts.md) it ends its final message with. Without one, the receipt of the Agent's own name, if `nodrail.yaml` declares one.                                                                                             |
| `spec.brief`                      | a shape's name, or an object                            | none           | The [shape](shapes.md) of the brief it must be started with. The hook checks each dispatch's brief before the agent starts (Claude Code and Copilot; Codex can't show it, so a start is denied there).                                   |
| `spec.brief.shape`                | a shape's name                                          | required       | In the object form: the brief's shape.                                                                                                                                                                                                   |
| `spec.brief.format`               | `fenced` or `header`                                    | `fenced`       | `fenced`: a final `nodrail-brief` YAML block in the prompt. `header`: flat `key: value` lines.                                                                                                                                           |
| `spec.brief.header.aliases.<key>` | a property's name                                       | none           | With `format: header`: a line's key read as that property (`ticket: issue`).                                                                                                                                                             |

## How it is enforced

- `apply` writes the host's agent file: description, model, tools, effort, `maxTurns` (Claude Code only), preloaded skills, the instructions, and marked sections that tell it its receipt and the briefs of the agents it starts ([contracts](../contracts.md#the-receipt-section-in-agent-files)).
- The hook names each call by the agent the host says made it: a subagent's call as that subagent, the session's other calls as the Team's `entry` (or `main` without one). Agent names are what the host reports, not an authenticated identity ([security model](../../../sdk/docs/security-model.md)).
- When the agent ends, its final message's receipt is read against its contract and recorded as its step's record; only a valid one counts for a [gate](gates.md).

## Commands

- `nodrail plan` shows each Agent resolved (and the sha256 of a `from` file); `--strict` makes a field the host file has that an Agent can't carry a problem.
- `nodrail eject <agent>` writes an Agent read `from` a file out in full.
- `nodrail import` turns a project's existing host agents into Agents ([import](../import.md)).
- `nodrail contracts render <agent>` prints the receipt and brief sections.

## See also

- [Team](team.md), [Skill](skill.md), [Receipts](receipts.md).
- [Give the roles to your agents](../playbooks.md#give-the-roles-to-your-agents-preview).
