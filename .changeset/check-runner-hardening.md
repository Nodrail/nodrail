---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

The check runner (`nodrail mcp --allow-checks`) runs only what the locked `nodrail.yaml` declares, in a clean copy of the observed revision, and records what it observed instead of a status of its own.

- **Locked manifest only.** The server refuses to register checks when `nodrail.yaml` differs from the sha256 that `nodrail.lock.yaml` recorded, when either file is a link or resolves outside the git work tree, or when the folder isn't in a git work tree.
- **Clean copy.** Each check runs in a temporary detached `git worktree` at HEAD with the work's tracked changes and untracked, not-ignored files applied: exactly what the revision covers. Ignored files (`node_modules`, caches, `.env`) aren't there, so a file planted in an ignored path of the live checkout can't change the result. The copy's revision must equal the work's before anything runs. The new optional `checks.<name>.setup: { command, timeout_seconds }` runs in the copy first, for dependencies the check needs (for example `pnpm install --frozen-lockfile --offline`). It may write only ignored files. Each run pays for a checkout, plus the setup if one is declared.
- **Whole process tree.** The check and its setup start in their own process group. On timeout, and once the command exits, the whole group is killed; on Windows, `taskkill /T /F` kills the tree.
- **Generic observation.** A run records `{ exit_code, started_at, finished_at, isolation }` (`isolation`: `worktree` or `worktree-setup`). The value validated against the team's contract holds the observed fields its shape declares, plus the fields the new `checks.<name>.record` derives from the observation with a declared mapping. Nodrail no longer records `status: passed|failed`. The tool answers with what it observed, the validation, and a redacted tail of stdout and stderr (at most 4 KiB each), which stays in the answer and is never recorded.
- **Only the check runner counts.** A new rule-file entry, `sources: { <evidence>: <producer id> }` (engine level 5), pins evidence to the one local producer whose events meet a gate. The compiled evidence contract carries the pin as the producer's `id`. `plan` writes one for each declared check (`runtime:check`). Events that `nodrail evidence run` or any other producer records under a check's name no longer meet a gate, and `evidence run` refuses the name.
- **Plan notes.** `plan` notes each gate on a check whose contract accepts a non-zero exit and whose requirement has no `where`. It also notes each gate whose contract refuses even a run that exits 0, a gate that never opens.

Migration, for projects that use checks from an earlier build of this release line:

- A contract that declares `status` gets it only through the check's mapping. Add `record: { status: { from: exit_code, map: { "0": passed, "*": failed } } }` to each such check, or change the contract to read `exit_code` and gate on `where: { exit_code: 0 }`. Until then, `plan` notes that the gate never opens, and every run is recorded as invalid evidence.
- `exit_code` is recorded wherever the contract declares it. `started_at`, `finished_at` and `isolation` are recorded where the contract declares them too, so a closed shape that doesn't name them is unaffected.
- A check whose name isn't declared as runtime-observed evidence in the policy now fails `nodrail policy lock`. Before, it failed only when the MCP server started.
- The lock of a project that declares checks changes: run `nodrail policy lock` and commit it. Evidence recorded for a check by `nodrail evidence run` no longer counts. Run the check through `nodrail_run_check` again.
- A check that needed ignored files from the live checkout, such as installed dependencies, fails in the clean copy until it declares a `setup`.
- The tool's answer no longer has `status`, and `revision-changed` is gone. A run is about the copy's revision, which can't change under it. Read `observed.exit_code` and `validation.state`.
