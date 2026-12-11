# Memory

A memory contract types the records agents keep through a memory [connection](connections.md): one [shape](shapes.md) for a record, with exactly one property of `role: kind` (a lesson, a decision, a customer fact), which agents may create or update each kind, which may delete, and the connection's operations that do it. It adds no storage and never deletes data: the connection's server keeps the records. Storing a lesson never promotes it to a rule; that is a policy change a person makes.

**Stability: grammar only** ([Stability tiers](README.md#stability-tiers)). The engine's contract compiler (`@nodrail/sdk`) reads it and checks it, but `nodrail plan` refuses it in `nodrail.yaml` in this release, so nothing enforces it yet. The examples below are checked with the engine's compiler, not with `plan`. What works today is a memory server as a connection, with its `data` kept from agents' other tools; see [Connections](connections.md#full-example).

- **Declared in:** the engine's contract grammar, under `memory:` (S06).

## Minimal example

```yaml grammar
shapes:
  lesson:
    properties:
      kind: { values: [lesson], role: kind }
      text: { type: string, max: 300 }
connections:
  team-memory:
    command: npx
    args: [-y, "@modelcontextprotocol/server-memory@2.2.1"]
    operations:
      create_entities: {}
memory:
  lessons:
    shape: lesson
    connection: team-memory
    operations: { create: create_entities }
    writers: { lesson: [] }
```

## Full example

```yaml grammar
shapes:
  team-note:
    properties:
      kind: { values: [lesson, decision], role: kind, report: true }
      text: { type: string, max: 300 }
      source_run: { type: string, max: 80, optional: true, share: cloud }
connections:
  team-memory:
    command: npx
    args: [-y, "@modelcontextprotocol/server-memory@2.2.1"]
    operations:
      create_entities: { input: team-note }
      add_observations: { input: team-note }
      delete_entities: {}
memory:
  notes:
    shape: team-note
    connection: team-memory
    operations:
      create: create_entities
      update: add_observations
      delete: delete_entities
    writers:
      lesson: [qa, reviewer]
      decision: [lead]
    deleters: [lead]
    max_records: 5000
---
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
kind: Agent
metadata: { name: reviewer }
spec: { instructions: ./reviewer.md }
```

## Fields

| Field                             | Type                           | Default  | Meaning                                                                                          |
| --------------------------------- | ------------------------------ | -------- | ------------------------------------------------------------------------------------------------ |
| `memory.<name>`                   | object                         | none     | One memory.                                                                                      |
| `memory.<name>.shape`             | a shape's name                 | required | The record's shape, with exactly one `role: kind` property.                                      |
| `memory.<name>.connection`        | a connection's name            | required | The connection that stores the records.                                                          |
| `memory.<name>.operations.create` | an operation of the connection | required | The operation that creates a record. Its `input`, if declared, must be the record's shape.       |
| `memory.<name>.operations.update` | an operation of the connection | none     | The one that updates a record.                                                                   |
| `memory.<name>.operations.delete` | an operation of the connection | none     | The one that deletes a record.                                                                   |
| `memory.<name>.writers.<kind>[]`  | agents' names, at most 50      | required | For each value of the kind property: the agents that may create and update records of that kind. |
| `memory.<name>.deleters[]`        | agents' names, at most 50      | `[]`     | The agents that may delete records.                                                              |
| `memory.<name>.max_records`       | 1 to 100,000                   | none     | The most records it should hold.                                                                 |

## How it is enforced

Not yet. The compiler checks that the operations exist on the connection, that each `writers` key is a value of the kind property, and that every agent named is declared.

## See also

- [Memory](../playbooks.md#memory-preview): a memory server as a connection, today.
- The engine's [contracts grammar](../../../sdk/docs/contracts.md#s06-memory-through-a-connection).
