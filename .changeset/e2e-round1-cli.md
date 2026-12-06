---
"@nodrail/cli": patch
---

Fixes from a self-hosted end-to-end run:

- A connected project whose Team has no `entry` plans and applies: the session agent `main`, which the Team's rules let start any member, is declared to the control plane with the Agents. Without an `entry`, no Agent may be named `main`.
- `apply` after `destroy` sets up a project made with `nodrail import` again, including links taken over with `--follow-links`. `destroy` keeps `.nodrail/adopted.json` and import's copies, so the project is as import left it, and says so; remove both to treat those files as yours again. An imported file or `.mcp.json` server you remove while nodrail holds none of it stays removed: `plan` names it until you restore it or take it out of `.nodrail/adopted.json`.
- `nodrail status` no longer lists Nodrail's own Codex `SubagentStart`, `SubagentStop` and `UserPromptSubmit` hooks as set up by someone else: every hook `apply` writes in `.codex/hooks.json` is read from one place.
- In a project that runs Claude Code and Codex or Copilot, `plan` and `apply` no longer refuse a run limit that counts dispatches on the other host: they note that it only warns there, and name the runtime that keeps it as declared. In a project where no runtime counts dispatches, they still refuse it unless it is `mode: warn`.
- Codex agent files and config leave out a Claude Code model (an alias such as `haiku`, or a `claude-…` name), which Codex can't run, and `plan` says so. Any other model, including a provider's name such as `anthropic/claude-…`, is kept.
- `plan` says that a check's evidence is recorded with the MCP tool `nodrail_run_check`, not `nodrail evidence run`, which refuses evidence the policy pins to the check runner.
