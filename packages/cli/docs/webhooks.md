# Webhooks (preview)

The control plane can tell your own systems when something happens: a job attempt ended, a gate or a budget held a call, a run was stopped. You say which events, which of their fields, and where they go under `notifications:` in `nodrail.yaml`; an admin adds the receiving URL in the console; each event arrives as a signed HTTPS `POST`. Nothing you didn't declare leaves.

> Every field of a notification, with examples: [Notification](objects/notifications.md).

This needs a project connected with `decide: cloud` and a control plane that sends webhook notifications (`notifications.webhook` in the `features` of `GET /api/v1/rules/live`). `nodrail plan` says when the server doesn't, and sends it none.

## Declare a notification

```yaml fragment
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
  held:
    source: { event: gate.held }
    fields: [gate, agent, run]
    to: { webhook: ops-alerts }
```

- `source: { event: <type> }` is one of the events below.
- `where` (optional) is a condition on the event's data, as in a contract's `where`: equal to a value, `in` a list, `min`/`max` for a number.
- `fields` are the paths the receiver gets, and only those. A field is one of the event's own, or `keys.<name>` for a key declared `share: cloud`; a key that isn't shared is refused when you lock.
- `to: { webhook: <name> }` names a webhook an admin added (see below). The URL and the signing secret are never in `nodrail.yaml` or in git.

`nodrail policy lock` checks each path against the event; `nodrail plan` lists the notifications it will publish; `nodrail apply` publishes them with the project's revision, and the control plane checks them again and refuses a webhook name it doesn't have, naming it. A notification covers the whole environment the project is published to: an event in any project's run, or in none (a job attempt, a stop), goes to it, and its delivery names the project that declared it. Two projects may each declare a notification of the same name, even to the same webhook; each sends its own delivery. Notifications to a role (`to: { role: admin }`) and on receipts, evidence or memory are part of the contract grammar but not sent yet, so `nodrail policy lock` refuses them.

## Events

| Type                   | When                                                             | Fields                                                                                                                                  |
| ---------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `job.attempt.finished` | A [job](jobs.md)'s attempt ended, from a machine or its workflow | `job`, `trigger`, `runner`, `attempt`, `outcome`, `exit_code`, `started_at`, `finished_at`, `github_repository`, `github_run_id`, `run` |
| `gate.held`            | A gate denied a call                                             | `gate` (its name in the rules), `agent`, `run`                                                                                          |
| `budget.reached`       | A budget or run limit denied a call                              | `budget` (its name in the rules), `agent`, `run`                                                                                        |
| `run.stopped`          | A person stopped a run, or a loop guard did                      | `run`, `by` (`person` or `guard`), `guard`, `reason`, `agent`                                                                           |

Each also has `keys.<name>` for the run's shared keys. An event is sent once per environment, project and notification: an attempt's end reported again, or a stop already made, sends nothing more. A gate or budget holding the same run's calls sends one event per five minutes of when the calls were held, not one per call. A hold a host decided offline and reports more than an hour later is recorded as usual but sends no event. The hour is read from the host's own decision time, so a host whose clock runs more than an hour behind sends no hold events at all; keep hosts' clocks synchronized.

## Add a webhook

In the console, **Settings → Webhooks → Add webhook** (workspace admins): a name (what `to: { webhook: }` says) and an `https://` URL. Or `POST /api/v1/webhooks` with `{"name": "ops-alerts", "url": "https://…"}` and a token with `workspace:settings`.

The signing secret (`whsec_…`) is shown once, then kept sealed with the deployment's key and never readable again, not even by admins. A new URL or secret is a new webhook: delete the old one. Deleting a webhook drops what was still queued for it. The page lists each webhook's last ten deliveries, how they went and when the next try is, and **Send test event** sends a signed `webhook.test` (ten a minute per webhook at most). Through the API, that is `POST /api/v1/webhooks/{id}/test` with a token with `workspace:settings`; like every write, it takes a JSON body, so send `{}` with `Content-Type: application/json` (`curl -X POST -H "Authorization: Bearer $NODRAIL_TOKEN" -H 'Content-Type: application/json' -d '{}' https://<your control plane>/api/v1/webhooks/<id>/test`). Without one it answers `422 INVALID_INPUT`.

A self-hosted control plane needs `WEBHOOK_SECRETS_KEY` (32 or more random characters) to add or send webhooks; keep it apart from database backups, so that a copy of the database holds no working secret. Deliveries queued while it is unset wait, and fail as `not_configured` after 24 hours.

**Rotating the key.** `WEBHOOK_SECRETS_KEY` takes several keys, comma-separated: the first seals each new webhook's secret, and every one opens the secrets it sealed (each sealed secret names its key). Put the new key first and keep the old one after it; replace each webhook added before (add it again, with its new secret, then delete the old one); then remove the old key. A webhook whose key is gone fails its deliveries as `secret_unreadable`. Every key must be 32 characters or more: one malformed key turns webhooks off until it is fixed (`webhooks: invalid` in `/api/health/ready`, and an error in the log). Nothing queued is given up on meanwhile; it goes once the key is fixed. Only an unset key fails what is queued, after 24 hours.

## What arrives

```http
POST /your/path HTTP/1.1
Content-Type: application/json
User-Agent: Nodrail-Webhooks/1
Nodrail-Event-Id: 0f8b2c1e-6d0a-4b8e-9a51-3c7d2e9f4b10
Nodrail-Event-Type: job.attempt.finished
Nodrail-Signature: t=1765188000,v1=5f2c…
```

```json
{
  "version": 1,
  "id": "0f8b2c1e-6d0a-4b8e-9a51-3c7d2e9f4b10",
  "type": "job.attempt.finished",
  "created_at": "2026-12-08T10:00:00.000Z",
  "workspace": "acme",
  "environment": "production",
  "project": { "id": "6a1f0c2e-1b3d-4e5f-8a9b-0c1d2e3f4a5b", "name": "app" },
  "notification": "failed-jobs",
  "data": {
    "job": "fix-issue",
    "outcome": "failed",
    "exit_code": 1,
    "run": "job:fix-issue:ENG-7",
    "keys": { "issue": "ENG-7" }
  }
}
```

`data` holds the declared `fields` only; a field the event doesn't have is left out. `project` is the project whose published revision declares the notification, and `notification` its name (both `null` for a test event).

**Delivery.** Any 2xx answer, within 10 seconds, delivers it; the answer's body is read up to 64 KiB and ignored. Anything else is tried again after 1, 5, 30 and 120 minutes, then the delivery fails, as the console shows. A self-hosted control plane sends the first try when the event is recorded; a retry that is due goes out on the next call of `POST /api/internal/notifications/deliver` with `Authorization: Bearer $NOTIFICATIONS_SECRET`, or with the next event recorded. The `scheduler` of the Compose file and the Helm chart makes that call every 5 minutes by default (`SCHEDULER_EVERY_SECONDS`, `scheduler.schedule`), so a retry can go out that much later than its time; without a scheduler, a failed delivery waits for the next event. A redirect counts as a failure and is never followed. Delivery is at least once: the same event can arrive twice, with the same `Nodrail-Event-Id`, so drop one you have seen.

**Where it may go.** `https://` only. Before each connection the control plane resolves the name and refuses it if any address is private, loopback, link-local or otherwise reserved, and connects to the address it checked, so a name can't be rebound to an internal one between the check and the connection. A self-hosted deployment may allow loopback for testing (`WEBHOOKS_ALLOW_LOCALHOST=true`): then a webhook may be `http://` to `localhost`, a `*.localhost` name, `127.0.0.0/8` or `[::1]`, and any `https://` name that resolves to loopback (such as `localtest.me`) is delivered too. Every other private, link-local or reserved address is still refused. Never set it on a deployment others use: anyone who can add a webhook could then reach services listening on the server's own loopback.

## Verify a delivery

`Nodrail-Signature` is `t=<unix seconds>,v1=<hex HMAC-SHA256>`, the HMAC of `<t>.<raw body>` keyed with the secret exactly as shown, `whsec_` included. Check it on the raw body, before parsing, compare in constant time, and refuse an old timestamp. A receiver in Node, with no dependencies:

```js
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const secret = process.env.NODRAIL_WEBHOOK_SECRET; // whsec_…
const seen = new Set(); // use your database in production

function verified(header = "", body, now = Date.now() / 1000) {
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=")));
  const t = Number(parts.t);
  if (!t || !parts.v1 || Math.abs(now - t) > 300) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${body}`).digest();
  const given = Buffer.from(parts.v1, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

createServer((request, response) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    if (!verified(request.headers["nodrail-signature"], body))
      return response.writeHead(400).end();
    const event = JSON.parse(body);
    if (!seen.has(event.id)) {
      seen.add(event.id);
      console.log(event.type, event.data);
    }
    response.writeHead(204).end();
  });
}).listen(8080);
```

Answer quickly and do the work after: a receiver that takes longer than 10 seconds is retried.
