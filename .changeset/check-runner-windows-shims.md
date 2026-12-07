---
"@nodrail/cli": patch
---

On Windows, a package manager's batch shim (`npm`, `pnpm`, `npx` and the like) started by its bare name now runs wherever `nodrail` starts a program: a declared check and its setup (`[npm, test]`), `nodrail evidence run -- npm …`, and a connection's `command` (`npx …`), served directly or through the MCP proxy. cmd.exe read such a shim's own folder (`%~dp0`) as the working folder, so npm failed with `Cannot find module …\node_modules\npm\bin\npm-cli.js`. `nodrail` now looks a bare name up in the absolute folders of the child's PATH, with its PATHEXT, and starts it by its absolute path. A command given as a path, and every command on macOS and Linux, starts as before.

- **Checks and `evidence run` fail closed.** A bare name that isn't in an absolute PATH folder doesn't start: the check records exit code 127, and `evidence run` exits 127, as on macOS and Linux. Windows would otherwise look in the working folder first, so a `vitest.cmd` committed to the project, or planted in a check's copy, could stand in for the real one.
- **Connections** keep a bare name that isn't found, for cmd.exe to run (one of its built-ins, say), as before.
- `PATH` and `PATHEXT` are read as Node reads them on Windows: in any case, and when two spellings are set (`PATH` and `Path`), the one that sorts first. A PATHEXT entry that is only `.` or holds a `\` or `/` is ignored.
- Finding the hosts' tools (`claude`, `codex`, `copilot`) on Windows uses the same lookup, so it too reads only absolute PATH folders.
