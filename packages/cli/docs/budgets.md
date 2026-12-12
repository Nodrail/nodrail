# Numeric budgets (engine level 5)

A numeric budget is an **operational limit** a team declares on what agents do: calls of an operation, an amount in the calls' input, a field of a measured result or subagent tokens, whatever the team's own contracts name. It is not your Nodrail bill. The grammar is the engine's ([`docs/contracts.md`](../../sdk/docs/contracts.md#numeric-budgets-enforced-engine-level-5), C03):

> Every field of a budget, with examples: [Budget](objects/budgets.md).

```yaml
- required_engine_version: 5
- rule: Publish
  tool: outbox
  operation: publish
  resource: { kind: mcp_tool, match: any }
  effect: allow
- budget: Publications per run
  id: publications
  count: { tool: outbox, operation: publish }
  limit: 3
  per: run
  otherwise: deny
```

## Labels

Each budget's label follows from what it counts and can't be configured:

| Counts                                                      | Label                                     | What it promises                                                                                                                                            |
| ----------------------------------------------------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `count`, `sum` of an `input.` path                          | **Enforced allowance**                    | Reserved before the call: concurrent calls can't take the last slot twice.                                                                                  |
| `sum` of a `result.` path, `tokens` with `source: measured` | **Measured usage · stops further work**   | Known only after a call: it stops the next one at the limit, it can't cap the call that crosses it. A step without a reading is unknown, and unknown holds. |
| legacy `tokens:` / `usd:`                                   | **Agent-reported usage · advisory limit** | What agents say in receipts. Still blocks at the limit.                                                                                                     |

## What apply sets up

When the effective policy has numeric budgets, `apply` registers the policy hook on the calls' outcomes as well, so reservations settle:

| Host        | Events                                                                      |
| ----------- | --------------------------------------------------------------------------- |
| Claude Code | `PostToolUse` and `PostToolUseFailure`, beside `PreToolUse`; never blocking |
| Codex       | `PostToolUse`, which not every call sends (below)                           |
| Copilot     | `postToolUse`, whose `toolResult.resultType` says success or failure        |

Codex has no failure event, and its `PostToolUse` doesn't say whether the call failed. Seen live on Codex 0.174.0, for shell commands:

- **An outcome is reported**, and the reservation consumed, when the command exits while the agent waits for it, whatever its exit code: non-zero, not found (127) or killed by a signal. So is one that outlives its first wait, if the agent waits for it again until it ends.
- **None is reported**, and the reservation stays unknown, when the call is rejected at the approval prompt, is interrupted or can't start, or when the command outlives its wait and ends by itself.

A project without numeric budgets gets exactly the files and settings it got before.

- **PostToolUse** consumes the call's reservation.
- **Released** only when a mediated connection's record says the call failed or never reached the provider.
- **Unknown**: a PostToolUseFailure without such a record, or no outcome at all (a declined prompt, a crash). An unknown reservation still counts until you reconcile it.

## Scope: what a local setup can enforce

| `across`                                                               | Who counts it                           | Local setup                                                                                                                                      |
| ---------------------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `run` (default for `per: step` and `per: run`; `per: day` must say it) | this run's ledger, under the run's lock | enforced                                                                                                                                         |
| `environment`                                                          | the shared online authority             | **fails activation**: shared budgets are enforced only on a control-plane-managed connection, and the local hook would hold every call it covers |

`per: day` counts the calendar day in its `timezone` (IANA), 23 or 25 hours when the clocks change. `plan` lists each budget with its label, unit, window, scope and how it is enforced here, and refuses `across: environment`; `nodrail contracts explain <budget>` says the same for one budget.

## `nodrail budgets status`

Each numeric budget, per run in the local ledger (`.git/nodrail/runs`): used of the limit, how much is reserved and unknown, unknown measured steps, and when a day window resets. Then every reservation without a known outcome, with its key. `--run <run>` limits it to one run; `--json` for scripts; `--policy <file>` reads one rule file instead of the locked policy.

```
Budgets (operational limits, not your Nodrail bill)
  publications · Enforced allowance · per run, across run
    main: 3 of 3 calls, 1 unknown

Reservations without a known outcome (each still counts)
  claude-code:toolu_01…  publications 1 calls  unknown  run main  2026-11-21T10:00:00.000Z
```

## `nodrail budgets reconcile <key> --consumed|--released --note <why>`

Your word on one reservation, once you know what happened: `--released` gives the slot back, `--consumed` keeps it counted. The note is required and kept in the ledger. It is written under the run's lock, so the hook's next decision sees it, and it replaces the runtime's settlement. `--run <run>` names the run when the key is in more than one.

Only the person on this machine reconciles local reservations; the setup guard refuses `nodrail` to agents. On the control plane, admins and policy managers reconcile shared budgets there, audited; the two don't mirror each other.

## Limits that stay

- A host hook that times out lets the call through on the host's side; `hook-guard` exits 2 at 15 s, so a hook that never answers blocks it.
- Local records can be changed by whoever owns the machine: this is the documented trust boundary, not attestation.

## Telemetry budgets

A telemetry budget (engine level 6) limits what the agents' own usage telemetry measured: spend in US cents, or tokens by type and model. Claude Code sends that telemetry once `nodrail apply` sets it up for a connected project (see [telemetry.md](telemetry.md)). Its label is **Measured spend · stops further work**: telemetry arrives about a minute after the requests it measures, so a budget stops further work once it is used up and can't cap the request that crosses it.

```yaml
- required_engine_version: 6
- budget: Run spend
  id: run-spend
  spend: { source: telemetry } # USD, in cents
  unit: usd_cents
  limit: 2000
  per: run
  across: run # run | environment | person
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

| Field                                           | Meaning                                                                                                                                                                                                                                |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spend: { source: telemetry, model? }`          | The measured cost, in `usd_cents`. Only measured spend is in dollars: an agent-reported `usd` budget stays refused as a numeric budget.                                                                                                |
| `tokens: { source: telemetry, types?, model? }` | Measured tokens of `types` (`input`, `output`, `cacheRead`, `cacheCreation`; all four by default), in `tokens`.                                                                                                                        |
| `model`                                         | A model name or a glob with `*` (`claude-opus-*`): only that model's usage counts.                                                                                                                                                     |
| `per`                                           | `run` or `day` (with its IANA `timezone`). Telemetry knows no steps, so `per: step` is refused.                                                                                                                                        |
| `across`                                        | `run`: this machine's run. `environment`: every run in the environment. `person`: the person the machine acts for (an enrolled machine's owner; a machine acting for nobody counts as itself).                                         |
| `models`                                        | Model levers: once the budget has used `deny_subagents_at_percent` of its limit, starting a subagent whose declared model matches `model` is denied. The main agent, and subagents already running, go on until the budget is used up. |

How the hook enforces it, on a control-plane-managed connection (`decide: cloud`):

- On `SessionStart`, `SubagentStart` and before each call, the hook asks `GET /api/v1/runtime/budgets/standing` where the budgets stand for its run. With telemetry budgets in the policy, `nodrail apply` adds the policy hook to Claude Code's `SessionStart`, next to the observation, and `nodrail status` reports it if it goes missing. The hook sends the run key's hash (`run_ref`, never the key itself, which can name a repository and a branch), the session's hash and, when a subagent is being started, its declared model; never a prompt or a tool input. One answer is reused for 10 seconds per run, in the hook's memory only.
- Once a budget is used up, every further call is denied: `Nodrail: budget run-spend used $20.13 of $20.00 this run (measured by telemetry, about a minute behind). Further work in this run is denied.`
- Past a lever, only starting a subagent on its model is denied: `Nodrail: budget run-spend is past 50 %: subagents on claude-opus-* are denied; start it on another model.` The main agent's calls, and those of a subagent already running on that model, go on until the budget is used up. The declared model is the Agent call's `model`, else the `model` in the frontmatter of `.claude/agents/<subagent_type>.md` in the project, else in `~/.claude/agents`; `inherit` or none matches no lever. Claude Code's aliases name a family: `opus` (and `opus[1m]`) matches a lever on `claude-opus-*`, `*opus*` or a `claude-opus-…` version, `sonnet` and `haiku` likewise, and `opusplan` both Opus and Sonnet.
- A session or a subagent can't be refused as it starts. Once a budget is used up, it is told so as it starts (`additionalContext`), and each of its calls is denied.
- A spend budget whose window has usage received with no known price (a model OpenAI's or Anthropic's page doesn't price) can't tell what was spent, so it holds like a used-up one, and the reason says so. Codex usage kept before Nodrail estimated costs never holds one ([telemetry.md](telemetry.md#what-nodrail-keeps)).
- When the control plane can't say where the budgets stand, the call is denied and can be retried. Watched (`enforce: watch`), nothing is asked and nothing denied.

Without a control-plane connection, nothing can count them: the hook denies every call they cover, and `plan` fails their activation, as it does for `across: environment`. `nodrail budgets status` lists them as counted by the control plane; the console's Policies → Budgets page shows where each stands, per run, person (or machine acting for nobody) or environment, for admins and policy managers, including which lever's share a window has passed. Removing or erasing a member deletes their person windows.
