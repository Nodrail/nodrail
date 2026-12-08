# nodrail mcp

`nodrail mcp` runs [Nodrail](https://nodrail.com), the open control plane
for AI coding agents, as an MCP server: ask Claude Code, or any MCP client,
what your agents did, grouped and filtered by the fields and keys your team
declared in `nodrail.yaml`, what a run cost, why a call was held, or what
your rules say. It reads this machine's run ledger, or your Nodrail control
plane, self-hosted or Nodrail Cloud, through the management API. It runs over
stdio, with a personal API token for the control plane, and it is read-only
unless you opt in.

## Querying steps

`query_steps` is one read over finished steps, the same on this machine and
in Cloud. It filters by `agent`, by any field of a step's record (`where`), by
[declared keys](../../sdk/docs/runs.md#keys) (`key: { "issue": "ENG-123" }`)
and by a window back from now (`since`: `30m`, `24h`, `7d`, at most `90d`). It
groups by a field path or `key.<name>` (`group_by`), and measures:

| Measure              | Answers                                                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `count`              | Finished steps                                                                                                                       |
| `first_pass`         | Of each run's first step of an agent a gate checks, how many the gate accepts (`count`, `of`)                                        |
| `gate_fail_rate`     | The calls a gate covers or held, and how many a gate held (`held`, `of`), whoever decided them                                       |
| `sum(<path>)`        | The sum of a numeric field, such as `sum(usage.usd)`                                                                                 |
| `per_merged(<path>)` | The sum over the steps each merged pull request's run did before it merged, and how many pull requests (`sum`, `merged`); Cloud only |

A step's record is `agent`, `verdict`, `findings`, `usage` (`tokens`, `usd`),
`state`, `contract` (the declared receipt's name), `value` (a declared
receipt's value) and `revision` (the digest of the definition of the agent
that ran it, see [by the agent's revision](cli.md#by-the-agents-revision)),
so `group_by: "value.team"` groups by a receipt's own field, and
`group_by: "revision"` compares an agent before and after a Skill change. Only scalar values group; a list, such as a fixed receipt's
`findings`, groups as no value. `where` compares values as text, so `3` and
`"3"` match. `list` (1 to 100) also returns the newest matching steps with
their records. `query` names a saved query (`queries:` in nodrail.yaml, see
[saved queries](cli.md#querying-steps)); the other inputs add to it. Rows
come in one order everywhere (booleans, numbers, then text by code point, no
value last), at most 500 of them; `truncated` says when there were more.

With a token the default is `source: cloud`, which reads
`GET /api/v1/runs/steps` (`where.<path>` repeats once per value; one value
is taken literally). The control plane keeps only a declared receipt's reporting
projection and the text its contract marks `share: cloud`, so a field it
doesn't keep groups as no value. It counts a report-only project's steps
only when the report names its project and machine (schema 2 or later), and
a step sent through connected mode and also reported counts once: the same
run, step and agent, from the project's enrolled installation, or, from an
installation without an enrollment, finished within five minutes of the
report. A gate covers a call the way it matches one when deciding: its
agent, installation, tool, operation, resource, conditions and expiry. A
call a connected hook decided and sent without its arguments has no
resource or parameters to match, so there everything but those decides,
as a local read counts it; a call a hook denied is held by the gate it
names.
`per_merged` attributes each step to the first merge from its run's branch
at or after it finished, as PR outcomes attribute cost; a base branch's
runs merge none. Cloud reads the calls `gate_fail_rate` needs oldest first,
for at most about 3 seconds; past that the answer is `truncated` and its
`notes` say so. Both sources leave out a call the hook refused before
recording it (a paused agent, a stopped run, a full run limit, a held path
lock, a used-up or unknown telemetry budget, an unnamed run, an
unreachable control plane): no run's ledger has it.

Without a token, or with `source: local`, it reads this machine's run
ledger: whole receipts, every value a declared receipt holds, and, for
`first_pass` and `gate_fail_rate`, the gates of the locked policy in the
folder it started in. The ledger keeps no call's resource or parameters, so
there a gate in force covers every call of its tool and operation, and a
call is held when the hook recorded the gate that denied it (hooks from
this release). The ledger knows no pull requests: `per_merged` is null, and
the answer's `notes` say so. Values come from receipts agents report about
their own work: Nodrail checks their shape, not that they are true.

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
read this machine (`query_steps`, from the run ledger of the folder it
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
| `query_steps`          | Finished steps, filtered, grouped and measured (see above); also without a token       |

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

Fields named `parameters` and `details`, and a receipt's `value` and
`issues`, hold what agents sent. The tools say
so, but an assistant can still be misled by text an agent wrote: that is one
more reason the publishing tool stays off by default.
