---
"@nodrail/cli": minor
---

`nodrail outcome submit` sends what happened to merged pull requests, for the cost of each PR that survives. Run from a GitHub Actions job on the default branch (an example workflow ships in `examples/workflows/nodrail-outcomes.yml`), it computes with git whether each PR merged unmodified, whether it was reverted, the lines it added and removed and how many of them changed again within the churn window (`--churn-days`, 7 by default), follows files renamed or moved since, reads which PR each merge came from with the job's read-only `GITHUB_TOKEN` (listing the PRs closed into the branch 100 a page, and leaving out PRs from forks), and sends only those counts and states with the job's OIDC token. Submissions stay within the control plane's 100 PRs and 64 KiB, and `--since` must reach two days past `--churn-days`. `--dry-run` prints what would be sent. `nodrail evidence submit` and `outcome submit` now share the OIDC and retry code.
