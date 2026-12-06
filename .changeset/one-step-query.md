---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

One read over finished steps, the same on this machine, in Cloud and over MCP: `nodrail runs query`, the MCP tool `query_steps` and `GET /api/v1/runs/steps`. A query filters by agent, by any field of a step's record (`where`), by a declared key (`key.<name>=<value>`) and by a window (`since`, up to 90 days); groups by a field path or `key.<name>` (`group_by`); and measures `count`, `first_pass`, `gate_fail_rate`, `sum(<path>)` and `per_merged(<path>)`. `list` also returns the newest matching steps with their records. Nothing is built in: a step's record is its agent, verdict, findings, usage, receipt state, contract name and declared receipt value, so `group_by: value.team` groups by a team's own receipt field.

- A team saves queries by name under `queries:` in nodrail.yaml and runs them with `nodrail runs query <name>` or `query_steps` with `query: "<name>"`; flags and inputs add to a saved query. A scorecard is a saved query (see the CLI docs).
- Locally the query reads the run ledger, with the locked policy's gates for `first_pass` and `gate_fail_rate`; it needs no login and sends nothing. The ledger knows no pull requests, so `per_merged` is null there.
- Cloud aggregates in SQL over the window, at most 500 groups (`truncated` says when there were more), and reads only what it keeps: a declared receipt's reporting projection and text its contract marks `share: cloud`. A step reported by a report-only project and through connected mode counts once, and calls a host decided count toward `gate_fail_rate` with the ones Cloud decided.
- `@nodrail/sdk` exports `stepQuery`, `queriesField`, `parseMeasure`, `stepQueryParams`, `stepQueryFromParams`, `stepRecord` and the answer types; `@nodrail/sdk/ledger` exports `queryRuns`. `nodrail-policy runs report` is unchanged and now reads through `queryRuns`.

Removed before release, with no aliases:

| Before                                                  | Now                                                                             |
| ------------------------------------------------------- | ------------------------------------------------------------------------------- |
| MCP `get_agent_scorecard`                               | `query_steps` with `group_by` and `measures`, or a saved `scorecard` query      |
| `GET /api/v1/insights/scorecard?by=…&field=…`           | `GET /api/v1/runs/steps?group_by=…&measures=…`; `field=x` is `group_by=value.x` |
| MCP `list_receipts`                                     | `query_steps` with `list`                                                       |
| `nodrail runs receipts --verdict v --limit n`           | `nodrail runs query --where verdict=v --list n`                                 |
| `GET /api/v1/runs/receipts`                             | `GET /api/v1/runs/steps?list=n`                                                 |
| `localScorecard`, `listReceipts`, `parseSince` (ledger) | `queryRuns` with `stepQuery`                                                    |
| `field_coverage`, distinct agents and executions        | `count` grouped by the field: steps without a value group as `null`             |

`nodrail runs query --source cloud` and `query_steps` with a token need a control plane with `GET /api/v1/runs/steps`; an older one answers 404.
