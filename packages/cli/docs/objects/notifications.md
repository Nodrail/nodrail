# Notification

A notification tells your own systems when something happens: a job attempt ended, a gate or a budget held a call, a run was stopped. You say which event, which of its fields, under what condition, and which webhook it goes to; the control plane sends it as a signed HTTPS `POST`. Nothing you didn't declare leaves. The webhook's URL and signing secret are added by an admin in the console, never in `nodrail.yaml`.

**Stability: preview.** It works and is tested, and may change in a minor release; the changelog says how. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** `nodrail.yaml`, under `notifications:`.
- **Sent by:** the control plane, for a project connected with `decide: cloud`, through its outbox: first try when the event is recorded, retries after 1, 5, 30 and 120 minutes on the scheduler's next call.
- **Status:** preview. Today `nodrail policy lock` accepts an `event` source sent `to: { webhook }`. Sources on receipts, evidence or memory, and `to: { role }`, are in the contract grammar but not sent yet, so `lock` refuses them.

## Minimal example

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
notifications:
  held:
    source: { event: gate.held }
    fields: [gate, agent, run]
    to: { webhook: ops-alerts }
```

## Full example

Failed or timed-out job attempts, with the issue key they worked on, which must be shared.

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
keys:
  issue:
    from: [env:NODRAIL_ISSUE, "branch:([A-Z][A-Z0-9]+-\\d+)"]
    share: cloud
notifications:
  failed-jobs:
    source: { event: job.attempt.finished }
    where: { outcome: { in: [failed, timed_out] } }
    fields: [job, outcome, exit_code, run, keys.issue]
    to: { webhook: ops-alerts }
  stopped:
    source: { event: run.stopped }
    fields: [run, by, guard, agent]
    to: { webhook: ops-alerts }
```

The grammar's other forms, which the engine compiles and `lock` refuses for now:

```yaml grammar
shapes:
  review-result:
    properties:
      verdict: { values: [ship, fix-first], role: verdict }
      findings:
        role: findings
        report: true
        properties:
          blocker: { type: integer, min: 0 }
receipts:
  reviewer: { shape: review-result }
notifications:
  blockers:
    source: { receipt: reviewer }
    where: { findings.blocker: { min: 1 } }
    fields: [verdict, findings.blocker]
    to: { role: policy_manager }
```

## Fields

| Field                                    | Type                                                                 | Default | Meaning                                                                                                                                                       |
| ---------------------------------------- | -------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `notifications.<name>`                   | object                                                               | none    | One notification, by name; its deliveries carry the name.                                                                                                     |
| `notifications.<name>.source.event`      | `job.attempt.finished`, `gate.held`, `budget.reached`, `run.stopped` | none    | One of the control plane's own events.                                                                                                                        |
| `notifications.<name>.source.receipt`    | a receipt's name                                                     | none    | A receipt's reported projection (grammar only, not sent yet).                                                                                                 |
| `notifications.<name>.source.evidence`   | an evidence's name                                                   | none    | An evidence's reported projection (grammar only).                                                                                                             |
| `notifications.<name>.source.memory`     | a memory's name                                                      | none    | A memory record's reported projection (grammar only).                                                                                                         |
| `notifications.<name>.where.<path>`      | a value                                                              | none    | Send only when the field at this path equals the value. At most 20 conditions.                                                                                |
| `notifications.<name>.where.<path>.in[]` | values, at most 50                                                   | none    | Or is one of these.                                                                                                                                           |
| `notifications.<name>.where.<path>.min`  | number or date                                                       | none    | Or is at least this.                                                                                                                                          |
| `notifications.<name>.where.<path>.max`  | number or date                                                       | none    | Or at most this.                                                                                                                                              |
| `notifications.<name>.fields[]`          | paths, at most 20                                                    | `[]`    | What the receiver gets, and only that: the event's own fields, or `keys.<name>` for a key declared `share: cloud`. `lock` checks each path against the event. |
| `notifications.<name>.to.webhook`        | a webhook's name                                                     | none    | A webhook an admin added (**Settings → Webhooks**). The control plane refuses a name it doesn't have when the project is applied.                             |
| `notifications.<name>.to.role`           | `admin` or `policy_manager`                                          | none    | People in a role (grammar only, not sent yet).                                                                                                                |

The events' fields: `job.attempt.finished` has `job`, `trigger`, `runner`, `attempt`, `outcome`, `exit_code`, `started_at`, `finished_at`, `github_repository`, `github_run_id`, `run`; `gate.held` has `gate`, `agent`, `run`; `budget.reached` has `budget`, `agent`, `run`; `run.stopped` has `run`, `by`, `guard`, `reason`, `agent`.

## How it is enforced

`nodrail apply` publishes the notifications with the project's revision; they cover the whole environment it is published to. Each delivery is signed (`Nodrail-Signature: t=…,v1=<HMAC-SHA256>`), goes only to `https://` addresses that don't resolve to private ones, and is sent at least once: drop an event id you have seen. A gate or budget holding one run's calls sends at most one event per five minutes.

## Commands

- `nodrail policy lock`: checks each path; `nodrail plan` lists what it will publish.
- Console **Settings → Webhooks**, or `POST /api/v1/webhooks`: add a webhook and send a test event.

## See also

- [Webhooks](../webhooks.md): what arrives, verifying the signature, retries and self-hosting.
