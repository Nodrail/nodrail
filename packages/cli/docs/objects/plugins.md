# Plugin

A plugin is a folder in the project that a host loads as one of its own plugins: skills, and MCP servers with their tools. You declare where the folder is, each server it brings with the operations agents may call (as for a [connection](connections.md)), and, for someone else's plugin, the git commit it comes from. `apply` lists it in a marketplace inside the project and switches it on; the hook judges its servers' calls by the server's name, so one rule covers both hosts. `agentPlugins` says which agents may use which plugins.

**Stability: preview.** It works and is tested, and may change in a minor release; the changelog says how. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** `nodrail.yaml`, under `plugins:` and `agentPlugins:`.
- **Written to:** `.claude-plugin/marketplace.json`, and `extraKnownMarketplaces` and `enabledPlugins` in `.claude/settings.json` (Claude Code); `.agents/plugins/marketplace.json`, and `[marketplaces]` and `[plugins]` in `.codex/config.toml` (Codex). Not set up on Copilot yet.
- **Called as:** tool `<server>`, operation `<tool>`, in rules.

## Minimal example

```yaml nodrail.yaml
kind: nodrail.project/v1
runtime: claude-code
resources: ./resources.yaml
imports:
  - "@nodrail/read-only"
plugins:
  desk-kit:
    source: ./vendor/desk-kit
    servers:
      ledger:
        operations:
          record: { resource: { kind: ledger_line, from: line } }
```

```json vendor/desk-kit/.claude-plugin/plugin.json
{ "name": "desk-kit", "version": "0.1.0" }
```

```json vendor/desk-kit/.mcp.json
{
  "mcpServers": {
    "ledger": {
      "command": "node",
      "args": ["${CLAUDE_PLUGIN_ROOT}/ledger.cjs"]
    }
  }
}
```

```js vendor/desk-kit/ledger.cjs
// The ledger server: an MCP server over stdio (not shown).
```

```yaml resources.yaml
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: support }
spec: { instructions: ./support.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Team
metadata: { name: desk }
spec: { entry: support, members: [support] }
```

```markdown support.md
Record each answer in the ledger.
```

## Full example

A plugin of your own for one agent only, on both hosts, and a published plugin pinned to one commit.

```yaml nodrail.yaml
kind: nodrail.project/v1
runtimes: [claude-code, codex]
resources: ./resources.yaml
imports:
  - "@nodrail/read-only"
  - ./policies/ledger.yaml
plugins:
  desk-kit:
    source: ./vendor/desk-kit
    servers:
      ledger:
        operations:
          record: { resource: { kind: ledger_line, from: line } }
  commit-commands:
    source: ./vendor/commit-commands
    from:
      git: https://github.com/anthropics/claude-plugins-official
      commit: "df9699a55c56707e9948a32951ea356638ea8519"
      path: plugins/commit-commands
agentPlugins:
  support: [desk-kit]
  lead: [commit-commands]
```

```json vendor/desk-kit/.claude-plugin/plugin.json
{ "name": "desk-kit", "version": "0.1.0" }
```

```json vendor/desk-kit/.mcp.json
{
  "mcpServers": {
    "ledger": {
      "command": "node",
      "args": ["${CLAUDE_PLUGIN_ROOT}/ledger.cjs"]
    }
  }
}
```

```json vendor/desk-kit/.codex-plugin/plugin.json
{ "name": "desk-kit", "version": "0.1.0", "mcpServers": "./.codex.mcp.json" }
```

```json vendor/desk-kit/.codex.mcp.json
{
  "mcpServers": {
    "ledger": { "command": "node", "args": ["./ledger.cjs"], "cwd": "." }
  }
}
```

```js vendor/desk-kit/ledger.cjs
// The ledger server: an MCP server over stdio (not shown).
```

```json vendor/commit-commands/.claude-plugin/plugin.json
{ "name": "commit-commands", "version": "1.0.0" }
```

```json vendor/commit-commands/.codex-plugin/plugin.json
{ "name": "commit-commands", "version": "1.0.0" }
```

```yaml resources.yaml
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: lead }
spec: { instructions: ./lead.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: support }
spec: { instructions: ./support.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Team
metadata: { name: desk }
spec:
  entry: lead
  members: [lead, support]
  handoffs: [{ from: lead, to: support }]
```

```markdown lead.md
Hand customer questions to support.
```

```markdown support.md
Answer, then record the answer in the ledger.
```

```yaml policies/ledger.yaml
- rule: Support records answers
  agent: support
  tool: ledger
  operation: record
  resource: { kind: ledger_line, match: any }
  effect: allow
```

## Fields

| Field                                                             | Type                                              | Default                           | Meaning                                                                                                                                            |
| ----------------------------------------------------------------- | ------------------------------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plugins.<name>`                                                  | object                                            | none                              | One plugin, by the name its manifests give it: lowercase letters, digits and `-`.                                                                  |
| `plugins.<name>.source`                                           | `./` folder                                       | required                          | The plugin's folder in the project, locked like the rest. It holds `.claude-plugin/plugin.json` and, for Codex, `.codex-plugin/plugin.json`.       |
| `plugins.<name>.servers.<server>`                                 | object                                            | `{}`                              | Each MCP server the plugin brings, by the name its manifests give it. It must differ from every connection's and every other plugin's server name. |
| `plugins.<name>.servers.<server>.operations.<tool>`               | object                                            | required                          | Every tool agents may call, as for a [connection](connections.md#fields); at least one. Any other is denied.                                       |
| `plugins.<name>.servers.<server>.operations.<tool>.resource.kind` | lowercase name                                    | required                          | The kind of thing the call acts on.                                                                                                                |
| `plugins.<name>.servers.<server>.operations.<tool>.resource.from` | an argument's name                                | required                          | The argument holding the resource's id.                                                                                                            |
| `plugins.<name>.from`                                             | object                                            | none                              | Where someone else's plugin comes from. `nodrail plugin fetch` copies it into `source`.                                                            |
| `plugins.<name>.from.git`                                         | `https://`, `ssh://`, `git@` or `file://` address | required                          | The repository.                                                                                                                                    |
| `plugins.<name>.from.commit`                                      | 40 hex characters, quoted                         | required                          | One commit. A branch or tag is refused: it can move to code nobody reviewed.                                                                       |
| `plugins.<name>.from.path`                                        | folder in that repository                         | its top                           | The plugin's folder in the repository.                                                                                                             |
| `agentPlugins.<agent>[]`                                          | plugin names, at most 50                          | every member may use every plugin | The plugins each agent may use. Any other member is denied the plugin's operations.                                                                |

## How it is enforced

- `plan` refuses a plugin whose manifests don't name it as declared or don't bring each declared server.
- Claude Code loads the plugin once you trust the folder. Codex lists it, and loads it only once you install it (`codex plugin add <name>@nodrail-<team>`); `plan` shows that step as `?`.
- The hook reads a plugin's calls by the server's name however the host spells them (`mcp__plugin_desk-kit_ledger__record` on Claude Code, `mcp__ledger__record` on Codex). An undeclared operation or a missing resource argument is denied; then the rules decide.
- The plugin's files are in the lock and kept from agents like the rest of the setup.

## Commands

- `nodrail plugin fetch [--check]`: copy (or compare) a `from` plugin at its commit.
- `nodrail policy lock`: review and record the plugin's files.
- `nodrail plan` and `apply`.

## See also

- [`nodrail import --plugin`](../import.md#a-claude-code-plugin): bring a plugin's agents, skills and servers into `nodrail.yaml` instead of keeping it a plugin.
- [Plugins](../playbooks.md#plugins-preview) and [a plugin from git](../playbooks.md#a-plugin-from-git).
- Nodrail's own [Claude Code and Codex plugins](https://github.com/Nodrail/agent-plugins) are a different thing: they connect a host to a Nodrail server without a repository setup ([How Nodrail works](../concepts.md#what-nodrail-is-made-of)).
