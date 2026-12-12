---
"@nodrail/cli": patch
---

On Codex, a failed call that a run limit counts gives its slot back when its session's turn ends, as `nodrail plan` already said. `apply` now adds the policy hook on Codex's `Stop` event when the policy has a run limit with `count: calls` or `count: dispatches`. Before, the slot stayed taken until that session's next prompt, or for 10 minutes. After upgrading, run `nodrail apply` again, then open `codex`, run `/hooks` and trust the new hook.
