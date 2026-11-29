---
"@nodrail/sdk": patch
---

Fixes from live agent sessions. Loop guards compare the call as described (tool, operation, resource and parameters) instead of the host's raw input, so a repeated `git status` is caught even when Claude Code words each Bash call's `description` (or `timeout`) differently. A stopped run's denial now carries the control plane's admission, so it is recorded in its run instead of as a late, unverified report, and every denial the hook decides that isn't a plain rule's says what denied it (a stopped run and who stopped it, a run limit with its counts, a path lock, a telemetry budget, a gate, a budget, a loop guard, or no rule), by kind and id only, even without call arguments. A change's touches and the path locks it took are given back when the change never runs: the host reports it failed, the hook denies it, or the turn ends without an outcome (Claude Code's own permissions refused it).
