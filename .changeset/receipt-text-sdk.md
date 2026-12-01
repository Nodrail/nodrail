---
"@nodrail/sdk": minor
---

Receipt text is local first. A receipt contract may mark a string or list of strings `share: cloud` (`local` is the default and keeps every digest as it was); the connected hook sends that text only when `nodrail.yaml` also sets `connect.receipt_text: cloud`, redacted with the decision redactor and capped at 500 characters a field and 2 KB a receipt. The connected hook now sends each finished step as it read the receipt (a fixed receipt's verdict, findings and usage; a declared receipt's state, issues and value without free text) instead of the block as written. Fixed receipts read optional `reason` and `lesson` text, which the local run ledger keeps and nothing sends. `@nodrail/sdk/ledger` adds `listReceipts` and `parseSince`; `@nodrail/sdk/contracts` adds `cloudValue`, `checkedReceipt` and `readCheckedReceipt`. An SDK older than this one can't read a ledger line that carries `reason` or `lesson`.
