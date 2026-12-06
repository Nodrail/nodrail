---
"@nodrail/sdk": patch
"@nodrail/cli": patch
---

A failing check no longer opens an evidence gate. A requirement without `where` on evidence whose shape has a top-level `status` that can be `passed`, such as the result `nodrail mcp --allow-checks` records, now compiles as `where: { status: passed }`. Failures are still recorded: as valid evidence of failure where the contract accepts `status: failed`, and as invalid evidence where it only accepts `passed`. A gate that wrote its own `where` is unchanged. Locks of policies with such a bare requirement change when they are next compiled.

`nodrail mcp --allow-checks` again loads a check whose contract only accepts `status: passed`, as written for the earlier issue-runner recipe, instead of refusing to start. `exit_code` is recorded only where the contract declares it.

Migration from `@nodrail/issue-runner@1.0.0`: the catalog module was removed before it was released, and there is no compatible alias. It hard-coded role names (`dev`, `qa`, `reviewer`, `gatekeeper`), evidence names and a per-issue session limit, which teams now declare themselves. A project that imports it no longer locks. Replace the import with its policy, renamed to your own agents and checks: declare `qa-tests` and `release-checks` as runtime-observed, revision-bound evidence with `status: { values: [passed, failed] }`, gate the reviewer's dispatch on `qa-tests`, and gate `git push` on both checks and a `ship` verdict from the reviewer. Declare each check under `checks:` in nodrail.yaml and run it with `nodrail mcp --allow-checks`. Add `run_limit` with `across: issue` only if you still want one session per issue.

Migration for issue keys read from a branch or brief: a build from earlier in this release line read them by default. They are now read only when nodrail.yaml declares `runs.issue_pattern` or the policy has a limit `across: issue`. To keep reading keys such as `ENG-123`, set `runs: { issue_pattern: '[A-Z][A-Z0-9]+-\d+' }` and run `nodrail apply`. Keys already pinned in a run's ledger stay pinned.
