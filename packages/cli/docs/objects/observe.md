# Observe

Observation records, at each session's start, how each host stands next to what `apply` set up: the revision, whether the hook runs, how many set-up files changed since, and how many agents, skills, MCP servers, plugins and hooks the host loads that Nodrail doesn't manage. By default it records counts only; `names` also records their names, which says what tools a person uses, so it is the project's choice. Records stay on the machine unless [telemetry](telemetry.md) sends them.

**Stability: preview.** It works and is tested, and may change in a minor release; the changelog says how. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** `nodrail.yaml`, under `observe:`. Without it, observation is on, counts only.
- **Run by:** a session-start hook `apply` adds on each host, which runs `nodrail observe` apart and returns at once.
- **Kept in:** `~/.nodrail/observations/`.

## Minimal example

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
observe:
  names: true
```

## Full example

No session-start hook at all: `nodrail status` still reads the project when you run it.

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
observe:
  names: false
  sessionStart: false
```

## Fields

| Field                  | Type    | Default | Meaning                                                                                        |
| ---------------------- | ------- | ------- | ---------------------------------------------------------------------------------------------- |
| `observe.names`        | boolean | `false` | Also record the names of what Nodrail doesn't manage. Never contents, environments or secrets. |
| `observe.sessionStart` | boolean | `true`  | Whether `apply` adds the session-start hook that records.                                      |

## How it is enforced

Observing never fails and never changes the project. On Codex, the new hook runs once you trust it in `/hooks`. With telemetry, each record is one `nodrail.observation` span per host, which a Nodrail control plane shows on its **Inventory** page.

## Commands

- `nodrail status`: each host as `apply` set it up, next to what is there now, and when it last recorded.
- `nodrail observe`: record now (what the hook runs).

## See also

- [Observation](../playbooks.md#observation-preview).
