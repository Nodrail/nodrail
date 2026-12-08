# PR outcomes: cost per merged PR that survives (preview)

Measured spend says what agent work cost. PR outcomes say what came of it: which pull requests merged as the agent wrote them, which were reverted, and how much of what they added was changed again soon after. Together they answer **what each surviving PR cost**, per agent, person, repo and model, in the console's **Insights** and on each run's page.

A GitHub Actions job computes the outcomes with git and sends them with the job's own OIDC token, as [`nodrail evidence submit`](evidence.md) does. No Nodrail token is involved, and nothing a person or agent wrote leaves the job: only counts, states, the PR's number, its head and base branch names and its merge commit.

## What is counted

For each pull request merged into the default branch in the last `--since` days (30 by default):

| Field                          | How git computes it                                                                                                                                                                                                                            |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `merged_unmodified`            | `git merge-tree --write-tree <branch before the merge> <PR head>` is the merge commit's own tree: nothing was changed while merging.                                                                                                           |
| `reverted`                     | A later commit on the branch says `This reverts commit <sha>` of the merge or one of the PR's commits, and wasn't reverted itself. `reverted_at` is that commit's time.                                                                        |
| `lines_added`, `lines_removed` | `git diff --numstat -M` from the branch before the merge to the merge: a renamed or moved file counts only the lines changed in it. Binary files count no lines.                                                                               |
| `churned_lines`                | Of the lines the PR added, how many `git blame` no longer attributes to the PR's commits on the branch as it stood `--churn-days` (7 by default) after the merge. A file renamed or moved since is followed to its new path. Empty until then. |

GitHub's API, read with the job's read-only `GITHUB_TOKEN`, only says which PR a commit merged: its number, branches, head commit and repository, merge commit and merge time. The PRs closed into the default branch since `--since` are listed first, 100 a page (`GET /repos/{repo}/pulls?state=closed&base=<branch>&sort=updated`), so a run takes about one request per 100 PRs. Only a commit that merged no listed PR (an earlier commit of a rebase merge, or a direct push) is asked about on its own (`GET /repos/{repo}/commits/{sha}/pulls`). If the token's hourly request budget is spent anyway, the job says so and sends nothing; the next run sends them.

Merge commits, squash merges and rebase merges are all counted. A squash merge's head is fetched from the PR's ref when the clone lacks it; a PR whose head can't be found is left out, and the job's log says so. A PR from a fork is left out too: no run in this repository worked on its branch, and its branch name (often `patch-1`) would join an unrelated run here.

A PR **survives** when it wasn't reverted and its churn window passed with at most half its added lines changed again. Until the window passes it is merged but not yet surviving.

## Cost

A PR's cost is the measured usage ([agent usage telemetry](telemetry.md)) of the run that worked on its branch, up to the merge. The run is the one [`runKey()`](../../sdk/docs/runs.md) gives that branch in a clone of the repository, `github.com/<owner>/<name>/<head branch>`: connected runs are joined by that key, local runs and usage by its hash. A branch name used again for a later PR counts only the work after the earlier PR merged. Runs started with `NODRAIL_RUN`, or from a clone whose `origin` names the repository differently (another host, owner or letter case), don't join.

- **Cost per merged PR**: the measured cost of the PRs merged in the window, over how many of them had a measured cost.
- **Cost per surviving PR**: the measured cost of the PRs whose fate is known (their window passed, or they were reverted), over how many of the PRs with a measured cost survived.

A PR no measured usage worked on (written by hand, or, for a member who sees only their own usage, by someone else's) counts as merged, reverted or surviving, but it's left out of both costs per PR: it has no cost to share, so counting it would understate them.

A person who doesn't see the whole workspace sees every PR but only their own usage in its cost.

## Set it up

1. **Add a verifier** for the workflow, as for evidence (`POST /api/v1/verifiers`, admins only), with the repository's numeric id, the exact workflow ref (`owner/repo/.github/workflows/nodrail-outcomes.yml@refs/heads/main`), `allowed_refs: ["refs/heads/main"]` and the environment.
2. **Let it send outcomes**: `PATCH /api/v1/verifiers/{id}` with `{"accepts_outcomes": true}`. A verifier sends none until an admin says so, and turning it off stops new ones and keeps those already stored. A job workflow (`.github/workflows/nodrail-job-*.yml`, or any workflow an active verifier lets send [job runs](jobs.md#in-the-control-plane)) is refused (`job-workflow`): it runs an agent.
3. **Copy the workflow** [`examples/workflows/nodrail-outcomes.yml`](../examples/workflows/nodrail-outcomes.yml) to `.github/workflows/` and set the repository variables `NODRAIL_WORKSPACE` (the workspace's id) and `NODRAIL_ENVIRONMENT`. If your default branch isn't `main`, name it in `on.push.branches` (the job reads the branch's name itself). It runs on each push to the default branch, reading the last 10 days, and daily, reading 30, so each PR's churn is counted once its window passes.

The job needs `id-token: write`, `contents: read` and `pull-requests: read`, and a full clone (`actions/checkout` with `fetch-depth: 0`): a shallow one is refused. Git 2.38 or later is needed for `merge-tree --write-tree`; GitHub's runners have it.

## `nodrail outcome submit`

```sh
nodrail outcome submit --workspace <id> -e <environment> [--churn-days 7] [--since 30d] [--branch <name>] [--url <url>] [--dry-run] [--json]
```

| Option         | Meaning                                                                                                    |
| -------------- | ---------------------------------------------------------------------------------------------------------- |
| `--workspace`  | The workspace's id, or `NODRAIL_WORKSPACE`. The token's audience names it.                                 |
| `-e`           | The environment's slug, or `NODRAIL_ENVIRONMENT`.                                                          |
| `--churn-days` | Days after a merge in which a changed added line counts as churn, 1 to 90. 7 by default.                   |
| `--since`      | How far back merges are read, `<n>d` up to `365d`, and at least `--churn-days` plus 2. 30 days by default. |
| `--branch`     | The default branch. Otherwise `origin`'s HEAD, else the job's branch.                                      |
| `--url`        | Your Nodrail, for self-hosting (or `NODRAIL_URL`).                                                         |
| `--dry-run`    | Print what would be sent and send nothing.                                                                 |
| `--json`       | Print the totals as JSON.                                                                                  |

With a nodrail.yaml at the repository's root that declares [keys](../../sdk/docs/runs.md#keys), each PR also carries `keys`: the values its head branch gives the `branch:` sources of the keys declared `share: cloud`, read in the job. A `keys:` that doesn't check is told and sends none.

`--since` must reach past each PR's churn window, with two days to spare for a late daily run: otherwise a PR leaves the read range before its window passes, its churn is never counted, and it never survives. A shorter `--since` is refused.

It reads `GITHUB_REPOSITORY`, `GITHUB_REPOSITORY_ID`, `GITHUB_TOKEN` and `GITHUB_API_URL` from the job. Each submission carries at most 100 PRs and 64 KiB (long branch names make fewer fit), each with a token of its own (a token is used once). A PR already known is replaced only by a newer observation, so running the job again changes nothing that didn't change.

Exit codes: `0` sent (or nothing merged), `1` the job couldn't compute them, `2` the command line was wrong, `3` the control plane refused them (the reason's code is printed: `outcomes-not-accepted`, `ref-not-allowed`, `repository-mismatch`, …), `4` it couldn't be reached after three tries.

## Reading them

- `GET /api/v1/outcomes?environment=&range=7d|30d|90d`: merged PRs, newest first, each with its cost and whether it survived.
- `GET /api/v1/insights/outcomes?environment=&range=&by=agent|person|project|model|key.<name>`: per row, the runs its measured usage worked on in the window and their merge rate (the share whose branch had a PR merged in the window; a repository's base branch is no run that merges, so it's left out), merged, merged unmodified, reverted and surviving PRs, the churn rate, and cost per merged and per surviving PR. A PR no measured usage worked on is under **No measured usage**, or, by a key, under the value its branch gives. By a [declared key](../../sdk/docs/runs.md#keys) (`key.issue`), usage counts under the value its run's hook shared, else the one its run's merged PR's branch gives, else under no value (`key: null`); and a value's cost per merged and per surviving PR is all its measured spend in the window, every run and session on it, over its merged and surviving PRs: what shipping it cost. A PR's values are read from its head branch by `nodrail outcome submit`, in CI, with the `branch:` sources of the keys the repository's nodrail.yaml declares `share: cloud`, and sent with it; the control plane keeps the names its environment's live policy shares and never runs an expression itself. No key is read by default, a PR submitted before a key was declared has no value for it, and an older CLI sends none. `totals` holds the same figures over every PR and run once, whatever the breakdown; `truncated` says the window held more merged PRs than one read counts (5,000), and the figures cover the newest.
- Run summaries (`GET /api/v1/runs`, `GET /api/v1/runs/{id}`) and local runs (`GET /api/v1/reported/runs`) carry the latest `outcome` of their branch.

Outcomes are kept a year after their merge, like runs.
