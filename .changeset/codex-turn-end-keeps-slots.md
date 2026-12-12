---
"@nodrail/sdk": patch
"@nodrail/cli": patch
---

On Codex, a run limit with `count: calls` no longer frees the slot of a command that is still running. Codex lets a command outlive its turn, and the session's next prompt, or the subagent's stop, gave the slot back while it ran, so another session got in. There a slot now ends only with the call's own outcome or 10 minutes from its start. Codex reports no outcome for a call that is rejected, interrupted or can't start, so that call holds its slot for the 10 minutes; `nodrail leases release <session> --confirm-ended` frees it sooner, with everything else that session holds. `plan` and the docs now say so. Before, they said a failed call's slot was freed when its turn ended.
