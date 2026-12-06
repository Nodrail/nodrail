---
"@nodrail/cli": patch
---

On Windows, a package manager's batch shim (`npm`, `pnpm`, `npx` and the like) started by its bare name now runs wherever `nodrail` starts a program: a declared check and its setup (`[npm, test]`), `nodrail evidence run -- npm …`, and a connection's `command` (`npx …`), served directly or through the MCP proxy. cmd.exe read such a shim's own folder (`%~dp0`) as the working folder, so npm failed with `Cannot find module …\node_modules\npm\bin\npm-cli.js`. `nodrail` now finds a bare name on the child's PATH with its PATHEXT and starts it by its absolute path. Only absolute PATH folders are searched, never the working folder or a relative entry, so a `npm.cmd` in a project or a check's copy is never the one that runs. A command given as a path, and every command on macOS and Linux, starts as before.
