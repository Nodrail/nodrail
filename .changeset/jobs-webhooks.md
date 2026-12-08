---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

Webhooks (preview): `notifications:` in `nodrail.yaml` can send the control plane's own events to your HTTPS endpoint, signed.

- **Events as a source:** `source: { event: job.attempt.finished | gate.held | budget.reached | run.stopped }`, with `where` on the event's data and `fields` naming exactly what is sent: the event's own fields and `keys.<name>` for keys declared `share: cloud` (a key that isn't shared is refused). `to: { webhook: <name> }` names a webhook an admin added in the console; its URL and signing secret are never in `nodrail.yaml` or git. The SDK adds `EVENT_TYPES`, `eventShape`, `compileEventNotification`, `keysRead` and `eventData`.
- **`nodrail policy lock`** checks each notification against its event; it refuses one `to: { role }` or on a receipt, evidence or memory, which nothing sends yet. **`nodrail plan`** lists the webhook notifications it publishes, and **`apply`** publishes them with the project's revision. A control plane that doesn't list `notifications.webhook` in the `features` of `GET /api/v1/rules/live` is sent none, and `plan` says so (`forServer`, `CONTROL_PLANE_FEATURES`).
