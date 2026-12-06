# nodrail mcp

`nodrail mcp` runs [Nodrail](https://nodrail.com) as an MCP server: ask Claude Code, or any MCP
client, what an agent did, why a call was denied, or what your rules file
says. It reads your Nodrail control plane, self-hosted or Nodrail Cloud,
through the management API. It runs over stdio with a personal API token, and
it is read-only unless you opt in.

## Agent scorecards

`get_agent_scorecard` groups finished steps and verdicts by agent or by a
[declared key](../../sdk/docs/runs.md#keys) (`by: "key.issue"`) for 7, 30 or
90 days. Set `agent` to filter by name, and `key` (`{ "issue": "ENG-123" }`)
to keep the runs with those values. With a token it reads
`GET /api/v1/insights/scorecard`, which also reports first-verdict acceptance
against the current gate rules, recorded gate holds, measured spend, and
cost per merged and surviving PR. A key's costs group its value's spend
across runs. A Cloud scorecard filtered by agent and grouped by a key omits
PR outcomes because those outcomes describe the value's whole work.

Cloud also accepts `field`, a dot-separated path to a scalar in a valid
receipt's checked reporting projection. For example, call
`get_agent_scorecard` with `{ "days": 30, "field": "issue" }`, or request
`/api/v1/insights/scorecard?days=30&field=metadata.case`. Values retain their
type, so the string `"1234"` and number `1234` are separate groups. Each row
reports distinct agents and executions. `field_coverage` reports how many
finished executions had that field. Missing or invalid values are left out.
Custom-field results omit spend and PR outcomes until those sources can be
joined reliably to the selected field. The Console's Insights scorecard has
a field-path selector; the API and MCP accept the same `field` path.
Report-only projects can contribute disclosed fields when they opt into receipt
telemetry and the control plane has the matching projection. The scorecard
uses the receipt for the exact reported finish. When the same enrolled
execution has an authoritative finish, that finish takes precedence.
Attribution comes from receipts the agents report about their own work:
Nodrail checks each one against its contract, not that it is true. Read a
field scorecard as the agents' account of their work, not as an audit.

Without a token, or with `source: local`, it reads the local ledger. A custom
field is grouped only when the receipt is valid and its digest matches that
agent's receipt contract in the project's locked policy. The local reader
applies that contract's report projection before grouping, so private and
unreported properties are omitted. Missing, invalid, or stale-contract
values are left out. As in Cloud, the answer says `by: "field"`, the
`field`, and `field_coverage`, and rows count distinct agents and executions
from finished steps only; action counts and usage remain on the preset views.
Those preset rows include intercepted action counts and usage agents reported
in receipts.
`get_run_report` and `get_outcome_insights` expose the corresponding Cloud
reports when more detail is needed.

## Read this first: who changes the rules

Nodrail's rules allow or deny what an agent may do, and nothing waits for a
person. The rules are yours to change, not the agent's.

**Never give this server a token with `rules:write` when it runs inside an
agent that Nodrail governs.** That agent could publish rules that allow what
Nodrail denies. Nothing on the server can tell your request from the agent's:
both arrive with your token.

- Use a `read` token. That is all the read tools need.
- The publishing tool exists only when you start the server with
  `--allow-publish` **and** the token has the scope **and** your role allows
  it. Leave the flag off unless you are the one at the keyboard and the
  assistant is not itself governed by Nodrail.
- Even then, never auto-approve `publish_rules` in your client. When the
  client supports MCP elicitation, the server asks you to confirm each call
  itself and does nothing if you decline. A client that can't ask gets no
  publish at all, unless you also pass `--client-confirms` to say its own
  per-call permission prompt is on.
- Everything published is recorded as you, "via API token _name_", in
  Activity.

## Set up

Create a token in Nodrail under **your account → API tokens** (the menu on your avatar) with only `read`.
Requires Node.js 22 or later. With the CLI installed, `nodrail mcp` works in place of `npx -y @nodrail/cli mcp`.

### Claude Code

```sh
claude mcp add nodrail --env NODRAIL_TOKEN=ndp_… -- npx -y @nodrail/cli mcp
```

Or in a project's `.mcp.json` (keep the token out of the repository: Claude
Code expands `${NODRAIL_TOKEN}` from your environment):

```json
{
  "mcpServers": {
    "nodrail": {
      "command": "npx",
      "args": ["-y", "@nodrail/cli", "mcp"],
      "env": { "NODRAIL_TOKEN": "${NODRAIL_TOKEN}" }
    }
  }
}
```

### Other MCP clients

Most clients take the same `mcpServers` entry:

```json
{
  "mcpServers": {
    "nodrail": {
      "command": "npx",
      "args": ["-y", "@nodrail/cli", "mcp"],
      "env": { "NODRAIL_TOKEN": "ndp_…" }
    }
  }
}
```

Without `NODRAIL_TOKEN`, the server uses the token saved by
`nodrail login`. With neither, it starts anyway with only the tools that
read this machine (`list_receipts`, from the run ledger of the folder it
starts in) and says so on stderr: nothing is sent anywhere. `--allow-publish`
still needs a token. Set
`NODRAIL_URL` for a self-hosted Nodrail: `NODRAIL_TOKEN` is only sent to that
address (or to Nodrail Cloud), never to a different `--url`, and tokens only
travel over https, except to `localhost`. Add
`"--environment", "production"` to `args` for an environment other than the
workspace's default.

### Opting in to publishing

Only for a person's own assistant, never for a governed agent, with a token
that has the scope:

```json
{
  "mcpServers": {
    "nodrail": {
      "command": "npx",
      "args": ["-y", "@nodrail/cli", "mcp", "--allow-publish"],
      "env": { "NODRAIL_TOKEN": "${NODRAIL_PUBLISH_TOKEN}" }
    }
  }
}
```

## Tools

Always available:

| Tool                   | What it does                                                                           |
| ---------------------- | -------------------------------------------------------------------------------------- |
| `whoami`               | The token's person, workspace, role, scopes and environments                           |
| `search_activity`      | Activity with its filters: `q`, `agent`, `outcome`, `kind`, `range`, `run`             |
| `get_activity_event`   | One event, with the action's parameters and reports                                    |
| `list_runs`, `get_run` | Runs (`key` narrows to key values), and one run's timeline; `stop` says why            |
| `get_rules_yaml`       | The active rules file                                                                  |
| `get_insights`         | Decision and rule numbers                                                              |
| `get_run_overview`     | One run's whole page but its timeline (see below)                                      |
| `get_spend`            | Measured spend by `model`, `person`, `project`, `agent` or `key.<name>` over a `range` |
| `list_active_runs`     | Runs with a live session now, idle or not, conflicts and a merge order                 |
| `list_pr_outcomes`     | Merged PRs over a `range`: unmodified, reverted, churn, survived, cost                 |
| `get_dashboard`        | The overview's figures (see below)                                                     |
| `list_receipts`        | Finished steps' receipts, newest first (see below); also without a token               |

`get_run_overview` takes the run's `id` (a UUID, as `list_runs` and
`get_dashboard` give it) and answers the run's summary with its measured `usage` by
model, `stop`, live sessions (`active`), the PR it merged as (`outcome`),
where telemetry `budgets` stand for it (empty for a token whose person sees
only their own usage), what its loop `guards` did (`denied` a call, or
`stopped` the run, by the id the rules file declares) and the other runs that
changed the same files (`overlaps`, counted by sha256 digest: no path leaves
the machine). `get_dashboard` answers spend today (since midnight UTC), cost
per surviving PR over 30 days, active and idle runs, stuck runs (idle, or a
loop guard denied a call in the last hour), stopped runs and conflicts. Cost
and tokens are what the agents' own telemetry measured, about a minute
behind; USD is a decimal string. These tools only read: a stop shows as the
`stop` field, and stopping, resuming or pausing stays with a person in the
console.

`list_receipts` takes `agent`, `verdict` (`none` for steps that ended without
one), `since` (`30m`, `24h`, `7d`), `limit` (1 to 100), `source` and, for
Cloud, `cursor` (`next_cursor` of the previous page).
`source: local` reads this machine's run ledger: each receipt's verdict,
findings and usage, a fixed receipt's `reason` and `lesson`, and a declared
receipt's whole value, none of which is sent to Nodrail (the MCP client you
start reads them, as it reads anything this tool answers). `source: cloud` reads
`GET /api/v1/runs/receipts`: the control plane keeps no free text but what a
contract marks `share: cloud`, redacted and capped (a connected project
sends it only with `connect.receipt_text: cloud`) (see
[receipt text](../../sdk/docs/contracts.md#free-text-local-first-share)). With
a token the default is `cloud`; without one only `local` answers. An agent
scorecard tool is to join it, local and Cloud alike.

Only when the token can publish rules:

| Tool            | What it does                                                                   |
| --------------- | ------------------------------------------------------------------------------ |
| `preview_rules` | Checks a rules file and says what publishing it would change. Changes nothing. |

Preview needs `rules:write` because Nodrail treats it as the first half of
publishing: it shows the publish plan and returns the revision and digest a
publish must name. To only check that a file is valid, use
[`nodrail-policy validate`](https://nodrail.com/docs/nodrail-policy) locally.

Only with `--allow-publish` and a token that can publish:

| Tool            | What it does                                          |
| --------------- | ----------------------------------------------------- |
| `publish_rules` | Publishes a file exactly as `preview_rules` showed it |

Fields named `parameters` and `details`, and a receipt's `reason`, `lesson`,
`value` and `issues`, hold what agents sent. The tools say
so, but an assistant can still be misled by text an agent wrote: that is one
more reason the publishing tool stays off by default.
