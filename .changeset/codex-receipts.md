---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

Receipt gates work on Codex. Each agent Codex starts with `spawn_agent` is a step of the run: `nodrail-policy hook --host codex` records Codex's `SubagentStart` and `SubagentStop` (Codex 0.169 or later), with the child's thread id and the type it was spawned as, and reads the receipt its final message ends with, as on Claude Code. An event that doesn't read that way records nothing, so a gate waiting for it stays shut; `wait_agent`'s result and the root's own `Stop` never finish a step. With gates, budgets or contracts, `nodrail apply` adds both events to `.codex/hooks.json`, without the deny fallback a tool call has, and `status` says which of them Codex doesn't trust yet; the Codex plugin's hooks (`codexHooks()` in `@nodrail/sdk/setup`) record them too. `plan` now says why Codex usage telemetry isn't set up: Codex reads `[otel]` only from the person's own config.
