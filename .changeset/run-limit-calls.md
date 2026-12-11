---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

A run limit can count tool calls (engine level 12): `count: calls`, with a rule's matcher (`command`, or `tool`, `operation` and `resource`, with `condition`) saying which calls hold a slot.

- **Counted by the hook on this machine,** across the project (every worktree of this clone), in the same lease store as limits per key. A slot is held from the call's start to its outcome, or until its session's turn ends; a call whose outcome never comes holds it for 10 minutes. A full limit denies the call, naming the session that holds the oldest slot.
- **Per host:** Claude Code and Copilot give the slot back at every outcome. Codex has no failure event, so a call that fails keeps its slot until its turn ends; `plan` says so. A background call can't be counted, so the limit blocks it (or warns, with `mode: warn`).
- **`apply`** installs the outcome and turn hooks the hook gives slots back on, and the lock asks for engine 12.
- **Subagents:** a main agent's turn ending gives back only its own calls; a subagent's are given back by their outcomes or its stop. A call's lease is never renewed: it runs out 10 minutes after the call started.
- **A guard against mistakes:** the matcher sees commands as the agent spells them, so it can't stop an agent set on getting past it. A command sent to the background with `&` is blocked like `run_in_background`.
- **Older engines:** a nodrail before this one that rewrites the lease store drops the `kind` and `agent` it doesn't know, so such a lease is then renewed and given back as a dispatch's: keep every hook on one version.
- **Connected projects can't use one yet:** the server refuses a rules file with one, `plan` refuses it with `decide: cloud`, and `apply`, `rules push` and the MCP publish tool refuse to give it to a control plane that doesn't list `limit.calls`.
