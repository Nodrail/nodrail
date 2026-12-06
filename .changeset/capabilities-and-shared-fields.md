---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

One capability handshake replaces the per-feature retries against an older control plane. The decision sender asks `GET /api/v1/runtime/capabilities` what the server reads (`run.keys`, `receipt.checked`), keeps the answer for an hour beside its queue, and sends each decision and step in that form: without the run's `keys`, or with a checked receipt's verdict, findings and usage instead, to a server that doesn't list them. A server without the route (404) is taken to read what every server since `@nodrail/sdk` 0.12.0 reads; any other answer leaves the queue for the next sender. A request refused for its input (`INVALID_INPUT`) makes the sender ask again once: when the server now reads less, as after a rollback, what it refused goes again in that form; otherwise the refusal is final. An upgraded server may get the older form for up to an hour.

A role's property (`verdict`, `findings`, `usage`), or any part of one, that says `share: local` stays on the machine on every path: the step, a step's telemetry span and an older server's reading go without it, and the control plane derives nothing from it. `nodrail plan` names each gate in a connected project that waits on a verdict kept local, and each reported value that isn't text yet says `share: local`. Telemetry spans carry no free text, even text that says `share: cloud`. The Cloud hook client no longer resends a call without `run.subject`, a permit's `subject` or a report's `measured` when a server refuses them: every published server reads them. `@nodrail/sdk/protocol` exports `CONTROL_PLANE_FEATURES`.

Migration from earlier builds of this release line, which were never published to npm and are changed with no aliases:

| Before                                                                   | Now                                                                                             |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `connect.receipt_text: cloud` in `nodrail.yaml`                          | Refused. Mark each field that may leave `share: cloud`, or set `share: cloud` on its shape      |
| `receipt_text` in `.nodrail/contracts.json`                              | Not written or read; run `nodrail apply`                                                        |
| `share: cloud` only on free text (`share-type`)                          | Any field takes `share: cloud` or `share: local`; a shape takes `share` as its fields' default  |
| A fixed receipt's `reason` and `lesson`, kept in the local ledger        | Notes like any other key, kept nowhere. Declare them as text fields of a receipt contract       |
| `reason`, `lesson` on a ledger `step.finished` line and on a step record | Removed; a ledger line with them no longer reads: start the run again or remove its ledger file |
| `SHARED_TEXT.receipt`                                                    | `SHARED_TEXT.value`                                                                             |
| `cloudValue(shape, value, text)`, `checkedReceipt(reading, shape, text)` | `cloudValue(shape, value, { text })`, `checkedReceipt(reading, shape)`                          |
| The sender's retry without keys, and its `no-keys.json`                  | The capability handshake; the file is no longer read                                            |
| The sender's retry with a text-free step, and its `fallbacks.json`       | The capability handshake; the file is no longer read                                            |
