---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

Agents take `maxTurns`, and `nodrail import` brings Claude Code plugins.

- **`maxTurns` on an Agent:** the most turns it takes before it stops, from 1 to 10000. `apply` writes it to Claude Code's agent file as `maxTurns`. Codex and Copilot have no per-agent turn limit, so `plan` says it isn't set there. It is a host-native limit: the policy hook, budgets and loop guards still judge every call. An agent revision changes only for an agent that sets it. `nodrail import` and an Agent read `from` a Claude Code file now carry `maxTurns`, and `nodrail eject` writes it.
- **`nodrail import --plugin <folder>`:** reads a Claude Code plugin's agents, skills and MCP servers as the project's own. A tool named as Claude Code names a plugin's (`mcp__plugin_<plugin>_<server>__<tool>`) is renamed as its connection names it. A server run from `${CLAUDE_PLUGIN_ROOT}` gets the plugin's folder in its place when the plugin is in the project, and isn't carried from one outside it. The plugin's hooks, commands and other parts are each named under "Can't carry over"; its hooks keep running beside Nodrail's hook while the plugin stays installed.
- **Every field import drops is named, with why:** `permissionMode` (what an agent may do is the policy's to decide), an agent's own `hooks` (put what they check in rules or checks) and `mcpServers` (declare them under `connections`), and any other field an Agent has no place for.
