---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

Waits for a run limit's slot are recorded, and a refusal's retry-after is an honest estimate.

- A call that waited under a limit's `wait` is recorded in the run ledger as `run.waited`: the limits that held it, how long it waited and whether it was `admitted` or `denied`. It never has the command, an argument or a key's value, and it decides nothing. Earlier releases skip it, and a field or an outcome a later release adds doesn't stop the ledger from being read.
- A full limit that counts calls or dispatches now says when a slot probably frees, estimated from how long the last calls under it took: `retry after about 4 min, an estimate from how long the last 12 calls under this limit took`. It used to repeat the limit's `wait`. With fewer than 3 calls to go by, it says it doesn't know. Limits without `wait` get the estimate too.
- The times are kept in `durations.json` beside the limit's leases: the limit, how long and when, at most 20 for each limit. No call is let in or denied on them.
- `nodrail runs audit` and `nodrail leases list` show, by limit, how many calls waited, how it ended, the typical and longest wait, and how long its calls take. `--json` has them as `waits`; `leases list --json` also has `notes`, the ledger files it couldn't read.
