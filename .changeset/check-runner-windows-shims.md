---
"@nodrail/cli": patch
---

On Windows, a declared check whose command is a package manager's batch shim, such as `[npm, test]`, `pnpm` or `npx`, runs. The check runner started it by its bare name, and cmd.exe then reads a shim's own folder (`%~dp0`) as the check's working folder, so npm failed with `Cannot find module …\node_modules\npm\bin\npm-cli.js`. It now finds the command on the check's PATH with its PATHEXT and starts it by its absolute path. Only the PATH's absolute folders are searched, never the copy the check runs in, so a `npm.cmd` committed to the project is never the one a check runs.
