# Connect

`connect` points the project at a Nodrail server, self-hosted or Nodrail Cloud: which workspace and environment, whether the policy is decided from the server's published copy (`decide: cloud`) or the repository's (`decide: local`), and whether it blocks (`enforce: on`) or only records (`watch`). With `decide: cloud`, `apply` publishes the locked policy to the environment and enrolls the machine; the hook then fetches the policy, checks its SHA-256 against the lock and decides on the machine, reports each decision and step, and reads what only the server holds: shared run limits, externally verified evidence, telemetry budgets.

**Stability: preview.** It works and is tested, and may change in a minor release; the changelog says how. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** `nodrail.yaml`, under `connect:`, usually written by `nodrail connect <url> --workspace <slug> --environment <slug>`.
- **Written to:** `.nodrail/connect.json`, which the hook verifies against the lock before using the machine's credential. Machine credentials live in `~/.nodrail/hosts/`, never in the project.

## Minimal example

```yaml nodrail.yaml
kind: nodrail.project/v1
id: 6a1f0c2e-1b3d-4e5f-8a9b-0c1d2e3f4a5b
imports:
  - "@nodrail/read-only"
connect:
  workspace: acme
  environment: development
  decide: cloud
```

## Full example

A self-hosted server, watch mode while the team tries it, a CI credential by reference, and decision reports with their redacted arguments.

```yaml nodrail.yaml
kind: nodrail.project/v1
id: 6a1f0c2e-1b3d-4e5f-8a9b-0c1d2e3f4a5b
imports:
  - "@nodrail/read-only"
connect:
  url: https://nodrail.internal.example
  workspace: acme
  environment: production
  decide: cloud
  enforce: watch
  credential: { fromEnv: NODRAIL_CREDENTIAL }
  report_arguments: true
```

## Fields

| Field                                     | Type                           | Default                   | Meaning                                                                                                                                                                                    |
| ----------------------------------------- | ------------------------------ | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `connect.url`                             | `https://` URL                 | `https://app.nodrail.com` | The server's address. Nodrail Cloud when left out.                                                                                                                                         |
| `connect.workspace`                       | slug                           | required with `cloud`     | The workspace, from the console.                                                                                                                                                           |
| `connect.environment`                     | slug                           | required with `cloud`     | The environment, such as `development` or `production`. An environment serves one project's live policy.                                                                                   |
| `connect.decide`                          | `cloud` or `local`             | required                  | `cloud`: fetch the locked policy the project published, report decisions and read server state. `local`: use the repository's policy; publish, pull, read and report nothing.              |
| `connect.enforce`                         | `on` or `watch`                | `on`                      | `watch` is audit mode: the policy blocks nothing, and the setup guard still protects the hook's own files. Works with `decide: local`, no server. See [Audit mode](#audit-mode-no-server). |
| `connect.credential`                      | a secret reference             | the enrolled machine's    | An agent installation credential (`ndr_…`) for CI and unattended hosts, never written anywhere.                                                                                            |
| `connect.credential.fromEnv`              | an environment variable's name | none                      | Read it from this variable, such as `NODRAIL_CREDENTIAL` from the CI secret store.                                                                                                         |
| `connect.credential.fromKeychain.service` | text                           | required                  | Or from a macOS Keychain generic password.                                                                                                                                                 |
| `connect.credential.fromKeychain.account` | text                           | none                      | Its account.                                                                                                                                                                               |
| `connect.report_arguments`                | boolean                        | `false`                   | Include each call's redacted descriptor and the policy's explanation in decision reports.                                                                                                  |

## Audit mode, no server

To try a policy on a repository that already has agents, hooks and plugins without blocking anyone, turn on audit mode. It needs no server, no account and no workspace:

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
connect:
  decide: local
  enforce: watch
```

`nodrail connect --local --watch` writes this block and locks it. On a repository with no `nodrail.yaml` yet, `nodrail import --watch` does the same. Then `nodrail apply`. `plan`, `apply` and `status` show watch as the mode.

The repository's policy decides, and nothing is sent anywhere. A call the policy would deny goes ahead. The run ledger records it as it happened, with its real `change` and the budgets it used, and adds a `run.watched` entry naming the rule, gate, budget or guard that would have denied it. `nodrail runs audit` reads those entries back, grouped by rule. `nodrail plan` prints how many calls would have been denied in the last 7 days.

Even in audit mode, the hook's own files stay protected. The lock pins `enforce`, so if an agent edits `.nodrail/connect.json`, its calls are refused. When the policy fits, run `nodrail connect --local` (`enforce: on`), then `apply` again. See [Bring Nodrail to an existing repository](../playbooks.md#bring-nodrail-to-an-existing-repository).

## How it is enforced

- `plan` compares the environment's live policy with the lock: in sync, apply publishes, drift, or takeover (another project owns the environment; `--replace-live` confirms).
- Every call asks the server whether its agent and run may go ahead (paused agents, stopped runs, shared run limits), with a 3-second limit. If the server can't be reached or doesn't answer, the call is blocked, unless the policy marks what the call needs `unreachable: allow`: see [When the control plane can't answer](#when-the-control-plane-cant-answer).
- The policy itself comes from a verified cached copy whose digest matches the lock when it can't be fetched. With no cache, a mismatched live policy or a rejected credential, the hook blocks in enforcement mode.
- The first enrollment claims the project id in the workspace for the person who enrolls; another person needs `projects:apply` from an admin.

## When the control plane can't answer

By default, a connected call the server doesn't answer is blocked. That includes no network, a request that takes longer than its time limit, and an HTTP 5xx. A policy can mark [run limits](run-limits.md) and the [budgets](budgets.md) the server counts (`across: environment`, or measured by telemetry) with `unreachable: allow` (engine level 11). A call those entries cover then goes ahead uncounted while the server can't answer:

```yaml rules
- required_engine_version: 11
- run_limit: Two runs at a time
  id: two-runs
  max_active_runs: 2
  across: environment
  unreachable: allow
- budget: Shared publishing
  id: daily-publishing
  count: { tool: outbox, operation: publish }
  limit: 50
  per: day
  timezone: UTC
  across: environment
  unreachable: allow
```

Everything else still blocks:

- **Stops and pauses can't be marked.** Without an answer, a call goes ahead only within 30 seconds of the server last saying its run isn't stopped and its agent isn't paused. Past that, every call blocks until the server answers again. A stop or pause given while the network is cut holds every call within 30 seconds at most.
- **Path locks always block.** Two agents would otherwise edit the same files.
- **Every run limit that can deny, and every shared budget the call needs, must say `allow`.** One that doesn't blocks the call. A `mode: warn` run limit denies nothing, so it never does.
- **A 3xx or 4xx is an answer, not an outage.** A redirect, a rejected credential or an unknown project blocks the call.
- **A budget the server reserved must also start.** When the reservation is answered and the start isn't, the call blocks.

Each call that goes ahead this way is recorded in the run ledger as a `run.unreachable` entry, just before its action. The entry names the entries the call went past. `nodrail runs audit` lists these calls, and `nodrail status` says when the last one was. `plan` and `policy lock` list each entry that newly goes ahead unanswered. The lock pins the policy, so an agent that edits a rule file to add `unreachable: allow` changes nothing until a person locks again.

When a request can't connect, or the access check takes longer than its 3 seconds, the hook opens a breaker for 10 seconds. While it is open, every request still goes to the server, with a 300 ms limit instead of its usual one, so calls in an outage aren't each slowed by a full time-out, and a server that answers still reports every stop and pause. Any answer closes the breaker. Other time-outs and 5xx answers block or pass only the call they happen on. The hook keeps the breaker, and when the server last said each run was or wasn't stopped, in `~/.nodrail/reach/`. The setup guard keeps every command an agent runs from writing there, by a wildcard too. A breaker more than 10 seconds ahead, or an answer from the future, is ignored.

The residual risk: an agent that can cut the machine's network gets past exactly the entries marked `allow`, and nothing else. Usually that lasts at most 30 seconds after the server last answered for its run. These are local files, though: while the server can't be reached, code the agent wrote and runs, which the hook doesn't see, can rewrite them, and then its calls pass those entries for as long as the outage lasts, as [running the project's code trusts the agent with it](../../../sdk/docs/security-model.md). While the server answers within the breaker's 300 ms, a rewritten file changes nothing.

## Commands

- `nodrail connect <url> --workspace <slug> --environment <slug>`: write `connect`, sign in, lock and plan. `--watch` sets `enforce: watch`.
- `nodrail connect --local [--watch]`: `decide: local`, no server; without `--watch`, `enforce: on`.
- `nodrail import --watch`: a new `nodrail.yaml` already in audit mode.
- `nodrail runs audit [--since 24h|7d|30d] [--json]`: what audit mode would have denied, by rule, and what went ahead while the control plane couldn't answer.
- `nodrail login --url <url>`: sign in for management commands; `--token-stdin` for CI.
- `nodrail apply`: publish and enroll this machine. `nodrail status`: the last connected policy check, and the last call that went ahead without an answer.

## See also

- [Connect to Nodrail](../playbooks.md#connect-to-nodrail), [Upgrade to connect](../cli.md#upgrade-to-connect).
- [How Nodrail works](../concepts.md#what-nodrail-is-made-of): what runs on the machine and what on the server.
