---
"@nodrail/cli": minor
---

`nodrail runs query --list` lists the receipts this machine's run ledger kept, newest first, with each declared receipt's values, and needs no login. Without a token `nodrail mcp` now starts with only `query_steps`, reading the local ledger, instead of refusing to start. `nodrail apply` writes each agent's receipt contract to `.nodrail/contracts.json` for the Cloud hook. `nodrail plan` lists, in a connected project, each gate `where` on a receipt value its contract keeps local (`share`), which is met locally and never in Cloud, and each exact comparison on shared text.
