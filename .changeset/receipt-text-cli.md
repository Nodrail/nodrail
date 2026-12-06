---
"@nodrail/cli": minor
---

`nodrail runs query --list` lists the receipts this machine's run ledger kept, newest first, and needs no login: a fixed receipt's `reason` and `lesson` show here and are never sent to Nodrail. Without a token `nodrail mcp` now starts with only `query_steps`, reading the local ledger, instead of refusing to start. `nodrail apply` writes each agent's receipt contract, and `receipt_text` when the project shares, to `.nodrail/contracts.json` for the Cloud hook. `nodrail plan` lists, in a connected project, each gate `where` on receipt text the control plane never has (not `share: cloud`, or `connect.receipt_text` isn't `cloud`): such a condition is met locally and never in Cloud.
