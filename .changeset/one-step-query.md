---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

One read over finished steps, the same on this machine, in Cloud and over MCP: `nodrail runs query`, the MCP tool `query_steps` and `GET /api/v1/runs/steps`. A query filters by agent, by any field of a step's record (`where`), by a declared key (`key.<name>=<value>`) and by a window (`since`, up to 90 days); groups by a field path or `key.<name>` (`group_by`); and measures `count`, `first_pass`, `gate_fail_rate`, `sum(<path>)` and `per_merged(<path>)`. `list` also returns the newest matching steps with their records. Nothing is built in: a step's record is its agent, verdict, findings, usage, receipt state, contract name and declared receipt value, so `group_by: value.team` groups by a team's own receipt field.

- A team saves queries by name under `queries:` in nodrail.yaml and runs them with `nodrail runs query <name>` or `query_steps` with `query: "<name>"`; flags and inputs add to a saved query. A scorecard is a saved query (see the CLI docs).
- Locally the query reads the run ledger, with the locked policy's gates for `first_pass` and `gate_fail_rate`; it needs no login and sends nothing. The ledger keeps no call's resource or parameters, so there a gate in force covers every call of its tool and operation; a call is held when the hook recorded the gate that denied it. The ledger knows no pull requests, so `per_merged` is null there and the answer's `notes` say why.
- Cloud aggregates steps in SQL over the window and reads only what it keeps: a declared receipt's reporting projection and text its contract marks `share: cloud`. A gate covers a call as it matches one when deciding (agent, installation, tool, operation, resource, conditions, expiry), and calls a host decided count with the ones Cloud decided. `per_merged` attributes each step to the first merge from its run's branch at or after it, per pull request (repository and number), and a base branch's runs merge none.
- Report-only steps count only when their report names its project and machine; a step sent through connected mode and also reported counts once (the same run, step and agent from the project's enrolled installation, or, without an enrollment to compare, finished within five minutes).
- Rows come in one order locally and in Cloud (booleans, numbers, text by code point, no value last), at most 500, and `truncated` says when there were more; the console says so too.
- Over the URL, `where.<path>` takes one value, or a JSON array of values, so a value may hold a comma. `nodrail runs query --where` takes a value whole: repeat it for more values.
- The hook records the gate that denied a call on its ledger `action` (`gate`). An SDK from before this release refuses a ledger line with it: after a downgrade, start a new run (`NODRAIL_RUN`) or remove the run's ledger file.
- `@nodrail/sdk` exports `stepQuery`, `queriesField`, `parseMeasure`, `stepQueryParams`, `stepQueryFromParams`, `stepRecord`, `sortRows`, `compareGroups` and the answer types; `@nodrail/sdk/ledger` exports `queryRuns`. `nodrail-policy runs report` is unchanged.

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
