---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

Receipt gates work on Codex. Each agent Codex starts with `spawn_agent` is a step of the run: `nodrail-policy hook --host codex` records Codex's `SubagentStart` and `SubagentStop` (Codex 0.169 or later), with the child's thread id and the type it was spawned as, and reads the receipt its final message ends with, as on Claude Code. An event that doesn't read that way records nothing, so a gate waiting for it stays shut; `wait_agent`'s result and the root's own `Stop` never finish a step. With gates, budgets or contracts, `nodrail apply` adds both events to `.codex/hooks.json`, without the deny fallback a tool call has, and `status` says which of them Codex doesn't trust yet; the Codex plugin's hooks (`codexHooks()` in `@nodrail/sdk/setup`) record them too. A child given another turn (`send_input`, `followup_task`) stops again with the same id: that turn finishes a new step, so the latest turn's receipt decides, as on Claude Code. `plan` now says why Codex usage telemetry isn't set up: Codex reads `[otel]` only from the person's own config.

**Upgrading (Codex plugin):** starting an agent and handing work to one (`spawn_agent`, `send_input`, `send_message`, `followup_task`, `resume_agent`, with or without Codex's `collaboration` or `multi_agent_v1` namespace in front) are now governed, so a gate can hold them. They are tool `codex`, operation `agent` (the spawned type as a resource of type `agent`) or the tool's own name. Until a rule allows them, each is denied.
