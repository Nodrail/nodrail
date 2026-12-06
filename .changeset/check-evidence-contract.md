---
"@nodrail/cli": patch
---

`nodrail mcp --allow-checks` loads a check whatever its evidence contract accepts, instead of refusing to start unless the contract accepts a fixed result shape. The result is validated against the team's contract when the check runs: one it refuses is recorded as invalid evidence and meets no gate. What a check records, and how a contract written in its own words maps it, is described with the check runner's hardening in this release.

Migration from `@nodrail/issue-runner@1.0.0`: the catalog module was removed before it was released, and there is no compatible alias. It hard-coded role names (`dev`, `qa`, `reviewer`, `gatekeeper`), evidence names and a per-issue session limit, which teams now declare themselves. A project that imports it no longer locks. Replace the import with its policy, renamed to your own agents and checks: declare `qa-tests` and `release-checks` as runtime-observed, revision-bound evidence whose contract reads `exit_code` (and write `where: { exit_code: 0 }` in each requirement, or accept only `exit_code: 0`), gate the reviewer's dispatch on `qa-tests`, and gate `git push` on both checks and a `ship` verdict from the reviewer. Declare each check under `checks:` in nodrail.yaml and run it with `nodrail mcp --allow-checks`. Add `run_limit` with `across: issue` only if you still want one session per issue.

Migration for issue keys read from a branch or brief: a build from earlier in this release line read them by default. They are now read only when nodrail.yaml declares `runs.issue_pattern` or the policy has a limit `across: issue`. To keep reading keys such as `ENG-123`, set `runs: { issue_pattern: '[A-Z][A-Z0-9]+-\d+' }` and run `nodrail apply`. Keys already pinned in a run's ledger stay pinned.
