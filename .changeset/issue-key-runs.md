---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

The existing run filters and reports can use a run-level issue key such as `ENG-123`. Set `NODRAIL_ISSUE` explicitly or configure `runs.issue_pattern` to read a branch or the first unclassified `issue` in a validated dispatch brief. Policies that already use `across: issue` retain the default branch pattern and brief binding. Other projects can declare an `issue` property with the same typing and disclosure rules as any custom brief or receipt field. The run-level key remains pinned in the ledger as a `run.issue` event, and `nodrail-policy runs` shows it.

An issue key is an identifier, not content, and unlike the run key it isn't hashed: reporting sends it as `nodrail.issue` on the run's spans, a connected hook as `issue` with each run and as `issue=` in each access check. `issueKey()`, `currentIssue()`, `pinIssue()` and `pinnedIssue()` are in `@nodrail/sdk/ledger`; `ISSUE_KEY`, `issueKeyOf()` and `issueFromBranch()` in the main entry.

`nodrail runs --issue ENG-123` lists the runs on one issue, and the table has an ISSUE column. In `nodrail mcp`, `list_runs` takes `issue` and `get_spend` takes `by: issue`.

A connected hook sends the configured run-level key. Reports (OTLP spans) carry a branch-derived key only with the project's `runs.issue_pattern`. `runs.issues: false` turns run-level keys off. A classified brief property never supplies the run-level key. Against a control plane from before issue keys, the sender resends a refused decision or step without its issue and leaves issues out for a day. Cost per merged PR by issue divides the issue's spend by its merged PR count.
