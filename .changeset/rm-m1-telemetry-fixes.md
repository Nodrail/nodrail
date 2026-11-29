---
"@nodrail/cli": patch
---

Agent usage telemetry setup fixes. `nodrail otel-headers` now finds the project from any folder inside it, so Claude Code's headers helper keeps working when `CLAUDE_PROJECT_DIR` isn't set. `plan` and `apply` report a conflict when `.claude/settings.local.json` turns on an `OTEL_LOG_*` content switch, because it would win over the project's settings and send prompt or tool content to Nodrail. `destroy`, or turning `agent_usage` off, now leaves the `env` entries and headers helper you already had, even when nodrail would have set the same value.
