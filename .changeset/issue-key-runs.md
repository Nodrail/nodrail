---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

Runs carry an issue key, such as `ENG-123`, so their cost, verdicts and PR outcomes add up per issue. The hook takes `NODRAIL_ISSUE`, else the `issue` of the first dispatch brief that declares one, else the branch name read with `[A-Z][A-Z0-9]+-\d+` or nodrail.yaml's `runs.issue_pattern` (apply writes it to `.nodrail/runs.json` and passes `--runs` to the hook). A key is a letter, then letters, digits, `_`, `.` or `-`, ending in a letter or digit, at most 64 characters; anything else is ignored with a warning. The run's first key is pinned in its ledger as a `run.issue` event: a key read from the branch gives way once to a declared one, and a different key declared later is recorded as ignored. `nodrail-policy runs` shows each run's issue.

An issue key is an identifier, not content, and unlike the run key it isn't hashed: reporting sends it as `nodrail.issue` on the run's spans, a connected hook as `issue` with each run and as `issue=` in each access check. `issueKey()`, `currentIssue()`, `pinIssue()` and `pinnedIssue()` are in `@nodrail/sdk/ledger`; `ISSUE_KEY`, `issueKeyOf()` and `issueFromBranch()` in the main entry.

`nodrail runs --issue ENG-123` lists the runs on one issue, and the table has an ISSUE column. In `nodrail mcp`, `list_runs` takes `issue` and `get_spend` takes `by: issue`.

A key the default pattern reads from the branch stays on the machine; declared keys and those read with the project's `runs.issue_pattern` are sent. `runs.issues: false` turns issue keys off. A brief whose `issue` property is classified is refused. Against a control plane from before issue keys, the sender resends a refused decision or step without its issue and leaves issues out for a day. By issue, cost per merged PR is the issue's whole spend over its merged PRs.
