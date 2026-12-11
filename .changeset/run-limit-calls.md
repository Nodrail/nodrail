---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

A run limit can count tool calls (engine level 12): `count: calls`, with a rule's matcher (`command`, or `tool`, `operation` and `resource`, with `condition`) saying which calls hold a slot.

- **Counted by the hook on this machine,** across the project (every worktree of this clone), in the same lease store as limits per key. A slot is held from the call's start to its outcome, or until its session's turn ends; a call whose outcome never comes holds it for 10 minutes. A full limit denies the call, naming the session that holds the oldest slot.
- **Per host:** Claude Code and Copilot give the slot back at every outcome. Codex has no failure event, so a call that fails keeps its slot until its turn ends; `plan` says so. A background call can't be counted, so the limit blocks it (or warns, with `mode: warn`).
- **`apply`** installs the outcome and turn hooks the hook gives slots back on, and the lock asks for engine 12.
- **Connected projects can't use one yet:** `plan` refuses it with `decide: cloud`, and `apply`, `rules push` and the MCP publish tool refuse to give it to a control plane that doesn't list `limit.calls`.
