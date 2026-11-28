---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

Telemetry budgets: a `budget` with `spend: { source: telemetry }` (US cents) or `tokens: { source: telemetry, types, model }` limits what the agents' own usage telemetry measured, per run or per day, for a run, the environment or a person (`across: person`), at engine level 6 (document version 5). A connected hook asks the control plane where they stand on SessionStart, SubagentStart and before each call, reusing an answer for 10 s per run in memory, and denies further work once one is used up; a `models` lever denies starting subagents on a matching declared model past a share of the budget. Without a control plane the hook denies the calls they cover and `nodrail plan` fails their activation; `nodrail budgets status` and `nodrail contracts explain` list them. Agent-reported `usd` stays refused. Budget run events now report their budget, amount, unit, state and measured path, with the call's budget key hashed.
