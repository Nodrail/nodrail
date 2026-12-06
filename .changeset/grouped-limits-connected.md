---
"@nodrail/sdk": patch
"@nodrail/cli": patch
---

A run limit grouped by a brief field no longer blocks a connected project's every call. The connected hook marks a call that starts a subagent with `dispatch=1` in the access check, and the control plane answers only that call for a grouped limit. The hook recognises a dispatch by its tool's name (`Agent`, `Task`, `spawn_agent`, `collaborationspawn_agent`); a subagent started any other way isn't counted or refused by a grouped limit. Reads, edits, shell commands and heartbeats are admitted as before. `plan` and `apply` report a grouped limit in deny mode as a problem in a connected project, across the environment, or on a host other than Claude Code, where it would deny every dispatch. `mode: warn` stays allowed. Locally, a grouped limit also checks a call's tool before its host, so on Codex and Copilot only a dispatch is refused.

With `missing: skip`, another agent's brief that declares the grouped field as classified or unreported counts as not declaring it: the policy compiles and that agent's dispatches go uncounted. With `missing: deny` it is still a compile error.
