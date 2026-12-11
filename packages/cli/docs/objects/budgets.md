# Budget

A budget limits how much agents may do: tool calls in a step, publications per run, the refunded amount per day, tokens or spend the agents' own telemetry measured. Once it is used up, every further call it covers is denied with a reason naming the budget. Every budget is one general form: a count, or a sum of a path, over a window (`per`: a step, a run or a day), for one partition (`across`: one run, the whole environment, or each person). `tool_calls`, `tokens` and `usd` are the older shortcuts for it.

**Stability: preview.** It works and is tested, and may change in a minor release; the changelog says how. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** a rule file, as an entry with `budget:` (engine level 3; `count` and `sum` need 5; telemetry budgets need 6; `unreachable` needs 10).
- **Counted by:** the hook, in the run ledger, for `across: run`; only the control plane for `across: environment` or `person` and for telemetry, so those need a project connected with `decide: cloud`.

## Minimal example

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
  - ./policies/budgets.yaml
```

```yaml policies/budgets.yaml
- required_engine_version: 3
- budget: Builder step
  step_agent: dev
  per: step
  tool_calls: 60
  warn_at: 40
```

## Full example

A count of a connection's operation per run, and a sum of an amount in its checked input per day.

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
  - ./policies/budgets.yaml
shapes:
  refund-args:
    properties:
      invoice: { type: string, max: 40 }
      amount: { type: integer, min: 1, unit: usd_cents }
connections:
  billing:
    command: node
    args: [./billing.mjs]
    operations:
      refund: { resource: { kind: invoice, from: invoice }, input: refund-args }
```

```js billing.mjs
// The billing connector: an MCP server over stdio (not shown).
```

```yaml policies/budgets.yaml
- required_engine_version: 5
- rule: Refunds
  tool: billing
  operation: refund
  resource: { kind: invoice, match: any }
  effect: allow
- budget: Refunds per run
  id: refunds-per-run
  count: { tool: billing, operation: refund }
  limit: 3
  per: run
- budget: Refunded per day
  id: refunded-per-day
  sum: { tool: billing, operation: refund, path: input.amount }
  unit: usd_cents
  limit: 50000
  per: day
  timezone: Europe/Madrid
  across: run
  otherwise: deny
```

Telemetry budgets, for a connected project whose Claude Code sessions send their usage:

```yaml rules
- required_engine_version: 6
- budget: Run spend
  id: run-spend
  spend: { source: telemetry }
  unit: usd_cents
  limit: 2000
  per: run
  across: run
  models:
    - { model: "claude-opus-*", deny_subagents_at_percent: 50 }
- budget: Opus output per person per day
  id: opus-output
  tokens: { source: telemetry, types: [output], model: "claude-opus-*" }
  limit: 2000000
  per: day
  timezone: Europe/Madrid
  across: person
```

## Fields

A budget has the fields [every entry](rules.md#every-entry) has (`id`, `title`, `desc`, `enabled`, `override`, which only replaces). Then one of `tool_calls`, `tokens`, `usd`, `count`, `sum` or `spend`, and:

| Field                                | Type                                            | Default                              | Meaning                                                                                                                                                                                                                                                                |
| ------------------------------------ | ----------------------------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `budget`                             | text, at most 200                               | required                             | The budget's unique name.                                                                                                                                                                                                                                              |
| `per`                                | `step`, `run` or `day`                          | required                             | The window. A step is one agent's work from start to finish; `day` is the calendar day in `timezone`. Telemetry knows no steps.                                                                                                                                        |
| `timezone`                           | IANA name, such as `Europe/Madrid`              | none                                 | With `per: day`: whose day.                                                                                                                                                                                                                                            |
| `across`                             | `run`, `environment` or `person`                | `run` for a step or run              | The partition. `environment` and `person` are counted only by the control plane; `person` is for telemetry budgets. `per: day` must say it.                                                                                                                            |
| `step_agent`                         | an agent's name                                 | every agent                          | Only this agent's steps.                                                                                                                                                                                                                                               |
| `tool_calls`                         | number                                          | none                                 | Count the actions recorded in the step or run, the one being decided included. A limit of 60 allows the 60th and holds the 61st.                                                                                                                                       |
| `tokens`                             | number, or a telemetry object                   | none                                 | A number: tokens the steps reported in their receipts (`usage.tokens`), or with `source: measured` the subagent tokens Claude Code measured.                                                                                                                           |
| `tokens.source`                      | `telemetry`                                     | required                             | In the object form: tokens the agents' own telemetry measured (level 6).                                                                                                                                                                                               |
| `tokens.types[]`                     | `input`, `output`, `cacheRead`, `cacheCreation` | all four                             | Which tokens count.                                                                                                                                                                                                                                                    |
| `tokens.model`                       | a model's name or a glob with `*`               | any model                            | Only this model's tokens.                                                                                                                                                                                                                                              |
| `usd`                                | number                                          | none                                 | US dollars the steps reported in their receipts: what agents say, not your bill.                                                                                                                                                                                       |
| `spend`                              | object                                          | none                                 | The provider's cost the agents' telemetry measured, in `usd_cents` (level 6). The only budget on real spend.                                                                                                                                                           |
| `spend.source`                       | `telemetry`                                     | required                             | Where the spend comes from.                                                                                                                                                                                                                                            |
| `spend.model`                        | a model's name or a glob                        | any model                            | Only this model's spend.                                                                                                                                                                                                                                               |
| `count`                              | object                                          | none                                 | Count the calls of one operation the hook let go ahead (level 5).                                                                                                                                                                                                      |
| `count.tool`                         | a tool's name                                   | required                             | The tool, such as a connection's name.                                                                                                                                                                                                                                 |
| `count.operation`                    | an operation's name                             | required                             | The operation.                                                                                                                                                                                                                                                         |
| `sum`                                | object                                          | none                                 | Sum an integer of one operation's calls (level 5): an `input.` path, reserved before the call, or a `result.` path, measured after it.                                                                                                                                 |
| `sum.tool`                           | a tool's name                                   | required                             | The tool.                                                                                                                                                                                                                                                              |
| `sum.operation`                      | an operation's name                             | required                             | The operation.                                                                                                                                                                                                                                                         |
| `sum.path`                           | `input.<path>` or `result.<path>`               | required                             | The integer, from the operation's declared `input` or `output` [shape](shapes.md).                                                                                                                                                                                     |
| `unit`                               | lowercase unit, such as `usd_cents` or `calls`  | the shape's                          | The unit of `limit`; it must match what is counted.                                                                                                                                                                                                                    |
| `limit`                              | whole number above 0                            | required for `count`, `sum`, `spend` | The limit, in minor units.                                                                                                                                                                                                                                             |
| `source`                             | `measured`                                      | none                                 | With a number `tokens`: what the host measured, not what agents reported.                                                                                                                                                                                              |
| `warn_at`                            | number below the limit                          | none                                 | From this amount, decisions carry a warning; nothing else changes.                                                                                                                                                                                                     |
| `models[]`                           | list                                            | none                                 | Levers on a telemetry budget: past a share of it, deny starting subagents on a model.                                                                                                                                                                                  |
| `models[].model`                     | a model's name or a glob                        | required                             | The subagents' model.                                                                                                                                                                                                                                                  |
| `models[].deny_subagents_at_percent` | number                                          | required                             | From this share of the limit used.                                                                                                                                                                                                                                     |
| `otherwise`                          | `deny`                                          | `deny`                               | What happens once it is used up, and to a call it covers that has no run to count in.                                                                                                                                                                                  |
| `unreachable`                        | `deny` or `allow`                               | `deny`                               | For a budget the control plane counts (`across: environment`, or telemetry): when it can't answer, block the call, or let it go ahead uncounted, recorded in the run ledger. See [When the control plane can't answer](connect.md#when-the-control-plane-cant-answer). |

## How it is enforced

- A budget never allows: when no rule allows a call, it stays blocked.
- An enforced allowance (`count`, `sum` of an `input.` path) is reserved before the call, so concurrent calls can't take the last slot twice; `apply` adds the outcome hooks that settle reservations.
- Measured usage (`sum` of a `result.` path, measured tokens, telemetry) is known only after a call: it stops the next call, it can't cap the one that crosses it.
- What agents report (`tokens`, `usd` without a source) is trusted as reported.

## Commands

- `nodrail budgets status`: where each local budget stands.
- `nodrail budgets reconcile <key> --consumed|--released --note <why>`: settle an unknown reservation.
- `nodrail contracts explain <budget>`: what one budget counts and how it is enforced here.

## See also

- [Budgets](../../../sdk/docs/runs.md#budgets), [Numeric budgets](../budgets.md), [Telemetry budgets](../../../sdk/docs/rules.md#telemetry-budgets).
- [Telemetry](telemetry.md): turning on the agents' usage telemetry.
