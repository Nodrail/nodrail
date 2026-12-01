---
"@nodrail/cli": minor
---

`nodrail runs receipts` lists the receipts this machine's run ledger kept, newest first, with `--agent`, `--verdict` (`none` for no verdict), `--since 7d` and `--limit`, and needs no login: a fixed receipt's `reason` and `lesson` show here and never leave the machine. `nodrail mcp` adds `list_receipts` (`agent`, `verdict`, `since`, `limit`, `source: local | cloud`), and without a token it now starts with only that tool, reading the local ledger, instead of refusing to start.
