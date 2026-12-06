---
"@nodrail/sdk": patch
"@nodrail/cli": patch
---

A run limit grouped by a brief field no longer blocks a connected project's every call. The connected hook marks a call that starts a subagent with `dispatch=1` in the access check, and the control plane answers only that call for a grouped limit. Reads, edits, shell commands and heartbeats are admitted as before. `plan` and `apply` report a grouped limit in deny mode as a problem in a connected project, across the environment, or on a host other than Claude Code, where it would deny every dispatch. `mode: warn` stays allowed. Locally, a grouped limit also checks a call's tool before its host, so on Codex and Copilot only a dispatch is refused.
