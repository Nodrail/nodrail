---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

Grouped dispatch leases no longer outlive the turn that took them. A dispatch rejected at the permission prompt, denied by another hook or interrupted gets no outcome event, so the parent session's `Stop` now gives back whatever it still holds, as path locks already did, and so does `SessionEnd` or a resumed session. An exception between the claim and the decision gives the claim back too. A release that finds the lease file busy tries again, and one that still fails says so on stderr instead of failing silently.

Decision on expiry: a lease also expires one hour after its parent session's last sign of life. Every event of the session renews it, including its subagents' tool calls, which carry the parent's session id, so a working dispatch keeps its slot. Renewal rewrites the lease file at most once a minute, so parallel subagents don't queue on its lock. An hour of silence usually means a crashed or abandoned session, but a live dispatch can be silent that long and then loses its slot while it works: a permission prompt left waiting, a long MCP call, a shell command whose timeout was raised past an hour, or a laptop asleep. A `Stop` that carries `agent_id` is a subagent's and gives back nothing. A dispatch moved to the background mid-flight outlives its turn and loses its slot at that turn's `Stop`. Without expiry, a crash before `SessionEnd` held the slot until someone released it by hand, and that risk outweighs the risk of freeing a live but silent dispatch.

Each lease now keeps a short session ref and its limit id. A refusal names the oldest holder by that ref. `nodrail dispatch list` lists the leases held in the clone, and `nodrail dispatch release <ref> --confirm-ended` accepts the ref as well as the full session id. A lease file written by this release can't be read by an earlier hook, which then fails closed on grouped dispatches until it is updated.
