---
"@nodrail/cli": minor
---

`nodrail outcome submit` sends what happened to merged pull requests, for the cost of each PR that survives. Run from a GitHub Actions job on the default branch (an example workflow ships in `examples/workflows/nodrail-outcomes.yml`), it computes with git whether each PR merged unmodified, whether it was reverted, the lines it added and removed and how many of them changed again within the churn window (`--churn-days`, 7 by default), reads which PR each merge came from with the job's read-only `GITHUB_TOKEN`, and sends only those counts and states with the job's OIDC token. `--dry-run` prints what would be sent. `nodrail evidence submit` and `outcome submit` now share the OIDC and retry code.
