---
"@nodrail/sdk": patch
"@nodrail/cli": patch
---

Audit mode (`enforce: watch`) no longer blocks or waits on a full run limit, and says which calls it would have denied.

- A call past a full run limit goes ahead at once and is recorded as `run.watched` with the new reason `limit` and the limit's id. A change a path lock would refuse, which already went ahead, is now recorded with the reason `path_lock`. `nodrail runs audit` and `nodrail plan` count both.
- `nodrail runs audit` names the calls, with counts: a command's program and subcommand, a file's path in the project, a subagent or skill, a web address's host. `--json` has them as `what`. Of a command, only its first word and a known program's subcommand are kept, and the name never leaves the machine.
- A run stopped with `nodrail stop` is now denied in audit mode without a server too. It went ahead before. So is a call whose run ledger can't be read, as it can't say the run isn't stopped.
- So is a connected run that a loop guard stopped, while the control plane hasn't taken the stop yet.
- A subagent started without the brief its contract asks for, and a connection call off its input contract, went ahead unrecorded. Both are now recorded with the reason `contract`.
- `nodrail runs audit` names a rule or gate by the id you declared, and counts it once. A gate on a command prefix was listed under the compiler's own id too, such as `review-first-args`.
- A call that goes unrecorded, as in a run of 20,000 events, is said on stderr.

`nodrail stop` and `nodrail resume` work on a run of 20,000 events or more. `nodrail policy runs` shows control characters in file, branch and step names as plain text.

`run.watched` has three new reasons and a new optional field, `call`; records without it still list. From this version on, a reason or a field that a later version adds to `run.watched` or `run.unreachable` doesn't stop the ledger from being read. Builds of 0.17.0 (`@nodrail/sdk`) and 0.14.0 (`@nodrail/cli`) from before this change can't read the new records; earlier releases skip them.
