---
"@nodrail/cli": minor
"@nodrail/sdk": minor
---

Audit mode with no server. `connect: { decide: local, enforce: watch }` lets every call go ahead and records what the policy would have denied:

- The run ledger has a new `run.watched` record, with the rule, gate, budget or guard that would have denied the call, and why (`rule`, `gate`, `budget`, `guard` or `unmatched`). Readers from before this release skip it.
- `nodrail runs audit [--since 24h|7d|30d] [--json]` groups those records by rule, with counts, agents and operations.
- `nodrail import --watch` writes a `nodrail.yaml` that is already in audit mode. It also takes a repository with hooks or MCP servers and no agents: the Team it writes has no members.
- `nodrail connect --local [--watch]` connects a project with no server.
- `nodrail connect <url> --watch` sets `enforce: watch`.
- `nodrail plan` prints the audit-mode commands in a repository that has host setup and no `nodrail.yaml`, and on a watched project, how many calls would have been denied in the last 7 days.
- A Team may now have no members (`members: []`).

The setup guard still denies in audit mode, the lock still pins the mode, and `plan --require-active` still fails.

Fix: a call that went ahead in watch mode was recorded in the ledger as denied, with `change: false` and no budget use. Later gates and budgets therefore read a history that hadn't happened. It is now recorded as what happened: `outcome: allow`, its real `change` and its reservations. Runs reported to a server from watch mode now show these calls as allowed. The decision report still says `would_deny`.
