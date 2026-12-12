---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

Remote MCP servers that sign in with OAuth: `sign_in: host` on a connection has Claude Code or Codex connect to its `url` and do the sign-in itself. `plan` prints the command you sign in with. Nodrail never sees the token, and the hook still judges every call: an operation you didn't declare is denied. Such a connection can't declare `input` or `output`, a bearer or an `Authorization` header, and its lock asks for engine level 13. Copilot isn't supported yet.

`nodrail policy lock` now shows every change to a remote connection, not only its URL: headers by name, operations, who connects to it, and one that is gone. It compares with the `nodrail.yaml` the committed lock was made from, so a change committed before it was locked shows too.
