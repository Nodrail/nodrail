# Server compatibility

Build both server images and the CLI, engine and agent plugins from the same
source revision. This checkout uses the `nodrail.com/v1alpha1` resource format
and the `/api/v1` control plane.

Before updating a fleet, verify that the intended host can publish or pull the
locked policy and report an allowed and a denied call to that server.

## Engine level 6 and the routes it needs

Rules files that use loop guards, run limits, path locks or telemetry budgets
ask for engine level 6 and compile to document version 5. Older engines and
hooks refuse such a policy instead of ignoring it. A connected hook at this
level also calls routes an older server doesn't have:

| Feature                     | Route the hook or CLI calls                                    |
| --------------------------- | -------------------------------------------------------------- |
| Agent usage telemetry       | `POST /api/v1/otlp/v1/metrics`, `POST /api/v1/otlp/v1/logs`    |
| A loop guard stopping a run | `POST /api/v1/runtime/runs/stop`                               |
| Run limits, stopped runs    | `GET /api/v1/runtime/access` with `run`, `session` and `event` |
| Path locks and overlaps     | `POST /api/v1/runtime/touches`                                 |
| A change that never ran     | `POST /api/v1/runtime/touches/release`                         |
| Telemetry budgets           | `GET /api/v1/runtime/budgets/standing`                         |
| PR outcomes from CI         | `POST /api/v1/outcomes`                                        |

Against a server without them, the hook can't tell where a telemetry budget
stands or whether a path lock is free, so it denies those calls with the
reason. A guard's stop the server refuses stays on the machine, where
`nodrail resume` lifts it. An older access check never answers a stopped
run or a full run limit, so neither holds until the server is upgraded, and
usage telemetry exports are refused, so runs show no measured cost. Upgrade
the server, and run its migrations, before applying a policy that uses level 6.

## Issue keys

A connected hook from this revision sends the run's issue key (`ENG-123`),
unless `runs.issues: false`, as `issue` with the run of each decision and
step, and as `issue` in each access check.

- An older server refuses a decision or step with a field it doesn't know
  (`INVALID_INPUT`). The hook's sender then sends it once more without the
  issue, and for the next 24 hours leaves issues out up front, so the run
  is still recorded, without its issue. An older server ignores the access
  check's `issue`. Upgrade the server, and run its migrations
  (`RunIssueKey`), for issues to count there.
- A run's local ledger gains `run.issue` events. An older SDK or hook can't
  read such a ledger and blocks that run's calls: downgrading the hook
  blocks each run it already pinned an issue in until the run is started
  again (`NODRAIL_RUN`) or its ledger file is removed.
- With `runs:` in nodrail.yaml, apply passes `--runs` to the hook. An older
  hook doesn't take the flag and refuses every call, so update the CLI and
  the hook together.

## Run limits per issue

A policy with a run limit `across: issue`, or any run limit with `mode`, is
refused by a server from before this revision, which doesn't know either:
upgrade the server before publishing one. The access check's `run_limit`
gains `issue`, `holder` and `missing_issue` for a limit per issue, and a
full limit that only warns answers as `run_limit_warning`; a hook from
before this revision can't read a policy that has either, so it fails
closed. No migration: a limit per issue counts `active_sessions.issue_key`.
