---
"@nodrail/sdk": patch
"@nodrail/cli": patch
---

Audit mode (`enforce: watch`) no longer blocks or waits on a full run limit, and says which calls it would have denied.

- A call past a full run limit goes ahead at once and is recorded as `run.watched` with the new reason `limit` and the limit's id. A change a path lock would refuse, which already went ahead, is now recorded with the reason `path_lock`. `nodrail runs audit` and `nodrail plan` count both.
- `nodrail runs audit` names the calls, with counts: a command's program and subcommand, a file's path in the project, a subagent or skill, a web address's host. `--json` has them as `what`. An argument's value is never recorded, and the name never leaves the machine.
- A run stopped with `nodrail stop` is now denied in audit mode without a server too. It went ahead before. So is a call whose run ledger can't be read, as it can't say the run isn't stopped.

`run.watched` has two new reasons and a new optional field, `call`. Records without it still list. Builds of 0.17.0 (`@nodrail/sdk`) and 0.14.0 (`@nodrail/cli`) from before this change can't read the new records; earlier releases skip them.
