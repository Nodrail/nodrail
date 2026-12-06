---
"@nodrail/cli": patch
---

Fixes from a self-hosted end-to-end run:

- A connected project whose Team has no `entry` plans and applies: the session agent `main`, which the Team's rules let start any member, is declared to the control plane with the Agents.
- `apply` after `destroy` sets up a project made with `nodrail import` again, including links taken over with `--follow-links`. `destroy` keeps `.nodrail/adopted.json` and import's copies, so the project is as import left it; remove both to treat those files as yours again.
- `nodrail status` no longer lists Nodrail's own Codex `SubagentStart`, `SubagentStop` and `UserPromptSubmit` hooks as set up by someone else: every hook `apply` writes in `.codex/hooks.json` is read from one place.
- `plan` and `apply` no longer refuse a run limit that counts dispatches on Codex. They note that it only warns there, and Claude Code keeps it as declared.
- Codex agent files and config leave out a Claude Code model (an alias such as `haiku`, or a Claude model's name), which Codex can't run, and `plan` says so. Any other model is kept.
- `plan` says that a check's evidence is recorded with the MCP tool `nodrail_run_check`, not `nodrail evidence run`, which refuses evidence the policy pins to the check runner.
