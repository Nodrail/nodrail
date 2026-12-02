---
"@nodrail/cli": minor
---

`nodrail runs receipts` lists the receipts this machine's run ledger kept, newest first, with `--agent`, `--verdict` (`none` for no verdict), `--since 7d` and `--limit`, and needs no login: a fixed receipt's `reason` and `lesson` show here and are never sent to Nodrail. `nodrail mcp` adds `list_receipts` (`agent`, `verdict`, `since`, `limit`, `source: local | cloud`, `cursor` for Cloud), and without a token it now starts with only that tool, reading the local ledger, instead of refusing to start. `nodrail apply` writes each agent's receipt contract, and `receipt_text` when the project shares, to `.nodrail/contracts.json` for the Cloud hook. `nodrail plan` lists, in a connected project, each gate `where` on receipt text the control plane never has (not `share: cloud`, or `connect.receipt_text` isn't `cloud`): such a condition is met locally and never in Cloud.
