# Declare anything

Nodrail is a control plane for AI coding agents that teams shape entirely in
`nodrail.yaml`. A team declares its own data and rules. Nodrail supplies the
engine that enforces them and the adapters that connect it to agent hosts and
tools. Every change to this repository follows that split.

## The rule

1. **Teams declare. Nodrail never assigns meaning.** Field names, types,
   allowed values, keys, verdict words and groupings come from the team's
   declarations. The code does not reserve a field name, special-case a value
   such as `passed` or `ship`, or ship a default pattern such as an issue-key
   regex. A built-in convention may exist only as an example in the docs, or
   as sugar that compiles to the general form.
2. **The engine is general.** One implementation per primitive, used by
   every feature that needs it. If a request looks like it needs a new config
   key, ledger event, column, endpoint or MCP tool, first express it with the
   primitives below. Add to a primitive, not beside it.
3. **Adapters are the only place for host or tool specifics.** Knowing how
   Claude Code, Codex or Copilot report a subagent, how a host's agent folder
   is laid out, or how to run a check safely is adapter code. Adapters emit the
   engine's general events and never decide policy.
4. **A team request becomes a recipe.** A request from one team is answered
   with a documented `nodrail.yaml` recipe over the primitives. It becomes code
   only when a primitive or an adapter is genuinely missing, and then the code
   is the missing primitive or adapter, not the request.
5. **Where data goes is the team's choice, and the engine enforces it.**
   Every declared field has `share: local | cloud`. Text is redacted and capped
   before it leaves the machine. Nothing undeclared leaves.

## The primitives

| Primitive | What a team declares                                                                                                             | What the engine does                                                                 |
| --------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Shape     | Fields with types, allowed values, `share`, `classification`                                                                     | Validates receipts, evidence and briefs; keeps only what may leave                   |
| Source    | Which adapter or command produces data: host hooks, `checks:`, CI, env, brief or branch                                          | Records what was observed, bound to the run and the code revision                    |
| Key       | `keys: { <name>: { from: [...], pattern } }`                                                                                     | Extracts and pins a value per run                                                    |
| Gate      | `requires: { receipt or evidence, where }`                                                                                       | Opens only on matching, valid, current data                                          |
| Limit     | What to count (runs, sessions, dispatches, or calls a rule's matcher covers), `per` which field or key, `max`, `missing`, `mode` | Counts live work per value, locally and in Cloud                                     |
| Budget    | What to `sum`, `per` which field, the window                                                                                     | Holds work when the sum passes the limit                                             |
| Read      | Filters, `group_by`, measures                                                                                                    | Lists and aggregates any declared field, the same way locally, in Cloud and over MCP |

## Checking a change

Before adding to the public surface, answer these in the pull request:

- Which primitive does this extend, or which adapter does it add?
- Does any code path depend on a specific field name or value that a team
  could have named differently? If so, make it a declaration.
- Could a team get this today with a recipe? If so, write the recipe instead.

The surface inventory test in `packages/sdk/tests/surface.test.ts` lists every
top-level `nodrail.yaml` key, ledger event type, public API route and MCP tool.
Adding to it changes `docs/design/surface.json`, which needs a maintainer's
review against this document.

Ledger readers skip `run.*` event types they don't know, so an older reader
can still read a newer run. That makes a new `run.*` type safe only when
skipping it can't change a decision. An event that a hook or gate decides on
must not be a skippable `run.*` type. Give it a name outside `run.*`, which
older readers refuse, or add a must-understand flag that makes readers fail
closed. The job events (`run.started`, `run.finished`, `run.session`,
`run.limited`) are records and decide no call. The hook's job checks fail
closed without them: a hook that can't find a running attempt gives no
`allow`.

Released surfaces that predate this rule, such as gate `verdicts:`, the
fixed receipt fields and the budget measures, keep working as sugar over the
general forms.
