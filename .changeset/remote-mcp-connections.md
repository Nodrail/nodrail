---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

Connections can be remote MCP servers.

- **`connections.<name>.url`:** a remote MCP server at an `https://` URL, over streamable HTTP, in place of `command`. Every host starts `nodrail connection run <name>` as for a local connection; Nodrail carries its messages to that URL alone, follows no redirect, and the hook judges every call by the connection's name, so an operation you didn't declare is denied. No host file holds the URL or a header.
- **`headers` and `bearer`:** headers sent to the remote server, plain or secrets by reference (`fromEnv`, `fromKeychain`), read only when the host starts it; `bearer` sends one as `Authorization: Bearer <secret>`. `plan` names each secret and whether it is set.
- **A permission change:** `nodrail policy lock` lists a new remote server, or a new URL for one, under "Remote servers" with its operations, and a lock with one asks for engine level 9. `apply` checks the server's tools over HTTP before writing anything. A remote server's operations can't declare `input` or `output` yet.
- **`nodrail import`** carries an `https://` remote server from Claude Code, Codex or Copilot with its headers, each read from the variable it names, instead of listing it as not carried. An `http://` or SSE server is still listed, with why.
