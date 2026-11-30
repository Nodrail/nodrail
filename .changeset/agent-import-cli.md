---
"@nodrail/cli": minor
---

`nodrail import` brings the setup you already have into `nodrail.yaml`. It reads each host's agents, skills and MCP servers in the project: Claude Code (`.claude/agents`, `.claude/skills`, `.mcp.json`), Codex (`.codex/agents`, `.agents/skills`, `[mcp_servers]` in `.codex/config.toml`) and Copilot (`.github/agents`, `.github/skills`, `.github/mcp.json`). It also reads any folder, glob or file it is pointed at (`nodrail import <path>`, `--agents`, `--skills`, `--mcp`), and with `--user` your own agents and skills. It writes an Agent per agent, with its instructions, model, effort, tools, disallowed tools and preloaded skills copied into the project (`--into`, `agents/` by default), a Team with no start agent, and a connection per MCP server whose tools the agents name.

The same agent on several hosts becomes one Agent. A difference between hosts stops the import, naming both files, unless `--prefer claude|codex|copilot` settles it. Everything it can't carry is listed, and `--strict` refuses any. It never follows a link. It shows its plan and asks; `--yes` skips the question, and `--dry-run` only prints.

Host files stay as they are. The ones `nodrail.yaml` now describes are recorded, with a copy, in `.nodrail/adopted.json`: `plan` shows them as rewritten (not as conflicts), `apply` replaces them, and `destroy` puts them back.

Agents' `tools`, `disallowedTools` and `effort` are written into each host's agent file where the host can say them, and `plan` names what a host can't. A team without an `entry` sets no start agent: no `agent` in Claude Code's settings (one nodrail set before is taken out), no `developer_instructions` in Codex's config, and no `--agent` for Copilot or in the hook.
