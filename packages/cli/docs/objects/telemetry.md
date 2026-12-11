# Telemetry

Telemetry sends each decision the hook makes, and each step and action of a run, to an OpenTelemetry receiver as spans: any backend that takes OTLP, a Collector you run, or a Nodrail control plane. It also says whether `apply` may turn on the agents' own usage telemetry (Claude Code's cost and tokens), which [telemetry budgets](budgets.md) and the console's measured cost need. A call's arguments, prompts and secrets are never sent.

**Stability: preview.** It works and is tested, and may change in a minor release; the changelog says how. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** `nodrail.yaml`, under `telemetry:`.
- **Written to:** `.nodrail/telemetry.json`, which both hosts' hooks read. The hook queues spans in `~/.nodrail/telemetry/` and a separate process sends them, so a receiver that is down never slows a decision.

## Minimal example

```yaml nodrail.yaml
kind: nodrail.project/v1
id: 3f1c2a8e-5b7d-4e0f-9a6c-1d2e3f405162
imports:
  - "@nodrail/read-only"
telemetry:
  traces:
    endpoint: http://127.0.0.1:4318/v1/traces
```

## Full example

Reports to a Nodrail control plane's OTLP endpoint with a reporting token, including projected receipts, and keeps the agents' own usage telemetry off.

```yaml nodrail.yaml
kind: nodrail.project/v1
id: 3f1c2a8e-5b7d-4e0f-9a6c-1d2e3f405162
imports:
  - "@nodrail/read-only"
telemetry:
  traces:
    endpoint: https://app.nodrail.com/api/v1/otlp/v1/traces?environment=development
    protocol: otlp-http/json
    bearer: { fromEnv: NODRAIL_TOKEN }
    receipts: true
    headers:
      x-collector-key: { fromEnv: OTLP_KEY }
      x-team: platform
  agent_usage: false
```

## Fields

| Field                                                  | Type                                     | Default              | Meaning                                                                                                                                                                                                               |
| ------------------------------------------------------ | ---------------------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `telemetry.traces`                                     | object                                   | none                 | Where to send decision and run spans.                                                                                                                                                                                 |
| `telemetry.traces.endpoint`                            | `http://` or `https://` URL              | required             | The OTLP/HTTP traces endpoint. For Nodrail: `<address>/api/v1/otlp/v1/traces?environment=<slug>`.                                                                                                                     |
| `telemetry.traces.protocol`                            | `otlp-http/protobuf` or `otlp-http/json` | `otlp-http/protobuf` | The encoding.                                                                                                                                                                                                         |
| `telemetry.traces.bearer`                              | a secret reference                       | none                 | A raw token sent as `Authorization: Bearer <token>`, such as a Nodrail reporting token (`inventory:write`).                                                                                                           |
| `telemetry.traces.bearer.fromEnv`                      | an environment variable's name           | none                 | Read it from this variable.                                                                                                                                                                                           |
| `telemetry.traces.bearer.fromKeychain.service`         | text                                     | required             | Or from a macOS Keychain generic password.                                                                                                                                                                            |
| `telemetry.traces.bearer.fromKeychain.account`         | text                                     | none                 | Its account.                                                                                                                                                                                                          |
| `telemetry.traces.headers.<name>`                      | text, or a secret reference              | `{}`                 | Headers sent with every export, as written.                                                                                                                                                                           |
| `telemetry.traces.headers.<name>.fromEnv`              | an environment variable's name           | none                 | A header's value from this variable.                                                                                                                                                                                  |
| `telemetry.traces.headers.<name>.fromKeychain.service` | text                                     | required             | Or from the Keychain.                                                                                                                                                                                                 |
| `telemetry.traces.headers.<name>.fromKeychain.account` | text                                     | none                 | Its account.                                                                                                                                                                                                          |
| `telemetry.traces.receipts`                            | boolean                                  | `false`              | Also send each declared receipt's projected fields (schema 3), only what its contract shares.                                                                                                                         |
| `telemetry.agent_usage`                                | boolean                                  | `true`               | Whether `apply` may turn on Claude Code's own usage telemetry (cost, tokens, model; no prompts) for a project connected to, or reporting to, a Nodrail. It asks first, and writes your own Claude Code user settings. |

## How it is enforced

Each decision is one `nodrail.decision` span: what the host was told, what the rules said, the rule, the agent, the tool, operation and kind of resource, and the policy's revision. With gates, budgets or guards, each run event is a `nodrail.run.event` span, with keys declared `share: cloud` as `nodrail.key.<name>`. With [observe](observe.md), each status record goes too. `plan` says how sending went: kept, refused, no readable answer, or dropped.

## Commands

- `nodrail plan` shows the receiver and the last sends.
- `nodrail apply --usage-telemetry` or `--no-usage-telemetry` answers the usage question; `nodrail destroy` takes it out of your user settings.

## See also

- [Telemetry](../playbooks.md#telemetry-preview), [Agent usage telemetry](../telemetry.md).
