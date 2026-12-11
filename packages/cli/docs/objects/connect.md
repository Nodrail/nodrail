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
- Every call asks the server whether its agent and run may go ahead (paused agents, stopped runs, shared run limits), with a 3-second limit. If the server can't be reached or doesn't answer, the call is blocked.
- The policy itself comes from a verified cached copy whose digest matches the lock when it can't be fetched. With no cache, a mismatched live policy or a rejected credential, the hook blocks in enforcement mode.
- The first enrollment claims the project id in the workspace for the person who enrolls; another person needs `projects:apply` from an admin.

## Commands

- `nodrail connect <url> --workspace <slug> --environment <slug>`: write `connect`, sign in, lock and plan. `--watch` sets `enforce: watch`.
- `nodrail connect --local [--watch]`: `decide: local`, no server; without `--watch`, `enforce: on`.
- `nodrail import --watch`: a new `nodrail.yaml` already in audit mode.
- `nodrail runs audit [--since 24h|7d|30d] [--json]`: what audit mode would have denied, by rule.
- `nodrail login --url <url>`: sign in for management commands; `--token-stdin` for CI.
- `nodrail apply`: publish and enroll this machine. `nodrail status`: the last connected policy check.

## See also

- [Connect to Nodrail](../playbooks.md#connect-to-nodrail), [Upgrade to connect](../cli.md#upgrade-to-connect).
- [How Nodrail works](../concepts.md#what-nodrail-is-made-of): what runs on the machine and what on the server.
