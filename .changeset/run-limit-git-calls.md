---
"@nodrail/sdk": patch
"@nodrail/cli": patch
---

A tool call under a run limit costs less. The hook asks git once for the repository's folders and its HEAD commit, not once per use (a call under a limit `across: machine` started 11 git processes, now 1), and keeps the root commit that names the repository in `.git/nodrail/root`, found again only when HEAD moves: finding it walks the whole history, 0.2 s in a repository of 100,000 commits.
