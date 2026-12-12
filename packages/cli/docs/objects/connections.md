# Connection

A connection is a tool server your agents call: an MCP server over stdio, such as a search over your handbook, a memory provider or a payments API, or a remote MCP server at an `https://` URL. You declare the command that runs it (or its URL), its environment or headers (secrets by reference only), and every operation agents may call, with what each one acts on. `apply` registers it with each host, the hook judges each call to it like any other tool call, and a call to an operation you didn't declare is denied. `agentConnections` says which agents may use which connections.

**Stability: preview.** It works and is tested, and may change in a minor release; the changelog says how. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** `nodrail.yaml`, under `connections:` and `agentConnections:`.
- **Written to:** `.nodrail/connections.json` (read by the hook), `.mcp.json` and `enabledMcpjsonServers` in `.claude/settings.json` (Claude Code), `[mcp_servers]` in `.codex/config.toml` (Codex), `.github/mcp.json` (Copilot). Each host starts it as `nodrail connection run <name>`, a remote one too: Nodrail carries its messages to the URL, so no host file holds the URL or a header.
- **Called as:** tool `<connection>`, operation `<tool>`, resource from the argument `resource.from` names, in rules.

## Minimal example

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
  - ./policies/handbook.yaml
connections:
  handbook:
    command: nodrail
    args: [connector, files-search, --folder, ./handbook]
    operations:
      search: { resource: { kind: collection, from: collection } }
```

```yaml policies/handbook.yaml
- rule: Search the public handbook
  tool: handbook
  operation: search
  resource: { kind: collection, match: exact, value: public }
  effect: allow
```

```markdown handbook/public/returns.md
Returns are free within 30 days.
```

## Full example

A connection with a secret and a contract on its arguments, one given to only one agent, and a memory provider whose data agents reach only through it.

```yaml nodrail.yaml
kind: nodrail.project/v1
runtime: claude-code
resources: ./resources.yaml
imports:
  - "@nodrail/read-only"
  - ./policies/tools.yaml
shapes:
  refund-args:
    properties:
      invoice: { type: string, max: 40, report: true }
      amount:
        { type: integer, min: 1, max: 100000, unit: usd_cents, report: true }
connections:
  billing:
    command: node
    args: [./connectors/billing.mjs]
    env:
      BILLING_URL: https://billing.internal.example/api
      BILLING_TOKEN: { fromEnv: BILLING_TOKEN }
    operations:
      refund:
        resource: { kind: invoice, from: invoice }
        input: refund-args
      lookup: { resource: { kind: invoice, from: invoice } }
  support-memory:
    command: npx
    args: [-y, "@modelcontextprotocol/server-memory@2.2.1"]
    env:
      MEMORY_FILE_PATH: ./memory/support.jsonl
    operations:
      search_nodes: {}
      create_entities: {}
    data: [./memory/support.jsonl]
  handbook:
    url: https://mcp.handbook.example.com/mcp
    bearer: { fromEnv: HANDBOOK_TOKEN }
    headers:
      X-Team: support
    operations:
      search: { resource: { kind: collection, from: collection } }
agentConnections:
  support:
    [support-memory, handbook, { connection: billing, operations: [lookup] }]
  finance: [billing]
```

```yaml resources.yaml
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: support }
spec: { instructions: ./support.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: finance }
spec: { instructions: ./finance.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Team
metadata: { name: desk }
spec:
  entry: support
  members: [support, finance]
  handoffs: [{ from: support, to: finance }]
```

```markdown support.md
Answer the customer. Hand refunds to finance.
```

```markdown finance.md
Refund what support hands you, up to the limit.
```

```js connectors/billing.mjs
// The billing connector: an MCP server over stdio (not shown).
```

```yaml policies/tools.yaml
- required_engine_version: 4
- rule: Look invoices up
  tool: billing
  operation: lookup
  resource: { kind: invoice, match: any }
  effect: allow
- rule: Small refunds
  agent: finance
  tool: billing
  operation: refund
  resource: { kind: invoice, match: any }
  where: { input.amount: { max: 5000 } }
  effect: allow
- rule: Support remembers
  agent: support
  tool: support-memory
  operation: search_nodes
  resource: { kind: mcp_tool, match: any }
  effect: allow
```

## Fields

| Field                                                      | Type                                     | Default                               | Meaning                                                                                                                                                                                                                             |
| ---------------------------------------------------------- | ---------------------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `connections.<name>`                                       | object                                   | none                                  | One connection. The name is the MCP server's (`mcp__<name>__<tool>`): lowercase letters, digits and `-`, never `claude-code`, `codex`, `files`, `shell` or `web`.                                                                   |
| `connections.<name>.command`                               | text, at most 300                        | required, or `url`                    | The program that runs the server over stdio, such as `node`, `npx` or `nodrail`. A project file it names is locked; a program from `PATH` isn't part of the project.                                                                |
| `connections.<name>.args[]`                                | text, at most 50                         | `[]`                                  | Its arguments. A `./` path is a project file, locked like the rest; a folder it names is data, read but not locked.                                                                                                                 |
| `connections.<name>.env.<VARIABLE>`                        | text, or a secret reference              | `{}`                                  | Its environment. A plain value is written as it is; a secret is `{ fromEnv: NAME }` or `{ fromKeychain: { service, account } }` (macOS), read only when the host starts it.                                                         |
| `connections.<name>.env.<VARIABLE>.fromEnv`                | an environment variable's name           | none                                  | Read the secret from this variable of the environment the host runs in.                                                                                                                                                             |
| `connections.<name>.env.<VARIABLE>.fromKeychain.service`   | text                                     | required                              | A macOS Keychain generic password's service.                                                                                                                                                                                        |
| `connections.<name>.env.<VARIABLE>.fromKeychain.account`   | text                                     | none                                  | Its account.                                                                                                                                                                                                                        |
| `connections.<name>.operations.<tool>`                     | object                                   | required                              | Every tool agents may call, by the server's own lowercase name; at least one. Any other tool is denied. `{}` when it names no resource.                                                                                             |
| `connections.<name>.operations.<tool>.resource.kind`       | lowercase name                           | required                              | The kind of thing the call acts on, as rules name it (`collection`, `invoice`). Without `resource`, the kind is `mcp_tool`.                                                                                                         |
| `connections.<name>.operations.<tool>.resource.from`       | an argument's name                       | required                              | The argument that holds the resource's id. A call without it is denied.                                                                                                                                                             |
| `connections.<name>.operations.<tool>.input`               | a shape's name                           | none                                  | The [shape](shapes.md) of the arguments. The hook checks them before any rule, and rules read them with `where: { input.<path>: … }`.                                                                                               |
| `connections.<name>.operations.<tool>.output`              | a shape's name                           | none                                  | The shape of the result, checked only by the connection Nodrail runs ([mediated connections](../connectors.md)); an invalid result is withheld from the agent.                                                                      |
| `connections.<name>.data[]`                                | `./` paths, 1 to 20                      | none                                  | What the server keeps, such as a memory file. Agents reach it only through the connection; it is never locked and never removed.                                                                                                    |
| `connections.<name>.url`                                   | an `https://` URL, at most 2000          | none                                  | A remote MCP server, over streamable HTTP, in place of `command`. No user, password or `#` in it; it takes `headers` and `bearer`, not `args`, `env` or `data`. Nodrail sends its headers only to this URL and follows no redirect. |
| `connections.<name>.headers.<Header>`                      | text, or a secret reference              | `{}`                                  | Headers sent to the remote server, as `env` is: a plain value, or `{ fromEnv: NAME }` or `{ fromKeychain: … }`, read when the host starts it. Not `Accept`, `Content-Type`, `Host` or the MCP session headers, which Nodrail sets.  |
| `connections.<name>.headers.<Header>.fromEnv`              | an environment variable's name           | none                                  | Read the header's value from this variable of the environment the host runs in.                                                                                                                                                     |
| `connections.<name>.headers.<Header>.fromKeychain.service` | text                                     | required                              | A macOS Keychain generic password's service.                                                                                                                                                                                        |
| `connections.<name>.headers.<Header>.fromKeychain.account` | text                                     | none                                  | Its account.                                                                                                                                                                                                                        |
| `connections.<name>.bearer`                                | a secret reference                       | none                                  | A secret sent to the remote server as `Authorization: Bearer <secret>`. Say it or an `Authorization` header, not both.                                                                                                              |
| `connections.<name>.bearer.fromEnv`                        | an environment variable's name           | none                                  | Read the token from this variable of the environment the host runs in.                                                                                                                                                              |
| `connections.<name>.bearer.fromKeychain.service`           | text                                     | required                              | A macOS Keychain generic password's service.                                                                                                                                                                                        |
| `connections.<name>.bearer.fromKeychain.account`           | text                                     | none                                  | Its account.                                                                                                                                                                                                                        |
| `agentConnections.<agent>[]`                               | connection names, or objects, at most 50 | every member may use every connection | The connections each agent may use. Any other member is denied them; the rules still decide each call.                                                                                                                              |
| `agentConnections.<agent>[].connection`                    | a connection's name                      | required                              | In the object form: the connection.                                                                                                                                                                                                 |
| `agentConnections.<agent>[].operations[]`                  | tool names, 1 to 100                     | required                              | Only these of its operations.                                                                                                                                                                                                       |

**Remote servers: no OAuth.** Nodrail signs in to a remote server with what you declare: static `headers`, or a `bearer` token. It doesn't do MCP's OAuth sign-in, and the host can't do it either, since it only sees the local command that carries the messages. For a server that only takes OAuth, use a personal access token or an API key if it offers one, or run a bridge that signs in as a `command` of your own.

## How it is enforced

- `plan` starts nothing and reads no secret: it shows each command line or URL and which secret goes where, and whether each is set. `apply`, once you accept, starts each connection once to list its tools and stops before writing anything if a declared operation or its resource argument is missing.
- The hook judges each call as the agent the host says made it: an undeclared operation, a missing resource argument, or invalid `input` is denied before any rule; then the rules decide.
- A connection gets only the environment it declares, its secrets resolved, plus `PATH`, `HOME` and the locale.
- `data` paths are kept from every agent's file tools and shell commands; only the connection reaches them.
- A remote server (`url`) is a permission change: `nodrail policy lock` lists a new one, or a new URL for one, under **Remote servers** with the operations agents may call, and the lock asks for engine level 9. The URL is in `nodrail.yaml`, so it is locked with it. A remote server's operations can't declare `input` or `output` yet: plan stops rather than leave the check unenforced.

## Commands

- `nodrail plan` and `apply`: set connections up, as above.
- `nodrail connection run <name>`: what each host runs; you don't run it yourself.
- `nodrail contracts validate input:<connection>.<tool> <file>`: check sample arguments.

## See also

- [Tool connections](../playbooks.md#tool-connections-preview), [Search connectors](../playbooks.md#search-connectors-preview), [Memory](../playbooks.md#memory-preview).
- [Mediated connections](../connectors.md): results, records and budgets on calls.
- [Plugins](plugins.md): servers that come inside a host plugin.
