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

A connected hook from this revision sends the run's issue key (`ENG-123`)
as `issue` with the run of each decision and step, and as `issue` in each
access check. An older server refuses decisions and steps with a field it
doesn't know, so their runs go unrecorded there; it ignores the access
check's `issue`. Upgrade the server, and run its migrations
(`RunIssueKey`), before updating hooks.
