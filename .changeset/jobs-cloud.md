---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

Jobs (preview) in the control plane: in a project connected with `decide: cloud`, each attempt's start and end reach the control plane (job, trigger, runner, invocation, attempt, times, outcome and exit code; never the brief, the event, the environment or a secret).

- **On a machine**, `nodrail job run` sends them through the hook's queue with the host's credential (`POST /api/v1/runtime/runs/lifecycle`), with the run's keys declared `share: cloud`, before it exits; a control plane that doesn't list `run.lifecycle` in its capabilities is sent none. What can't be queued or sent is said on stderr, never thrown into the job. The SDK adds `lifecycleItem` and `lifecycleReporter` (`@nodrail/sdk/ledger`) and the `run.lifecycle` feature.
- **For a `github-actions` job**, the job that runs the agent gets no OIDC token. `nodrail apply` writes two reporting jobs around it in a connected project's workflow, each with only `id-token: write` (and `contents: read` to name the run, for the first), running only nodrail, pinned and signature-checked: `started` (`nodrail job report started <name>`) before it, under the job's filter, and `finished` (`nodrail job report finished <name>`) after it, whatever its result, sending GitHub's result for it (`needs.run.result`) with the outcome and exit code it reported as hints the control plane keeps only when they are valid and agree. The start's deadline allows twice the workflow's minutes, for a run queued behind its last one. `NODRAIL_WORKSPACE: ${{ vars.NODRAIL_WORKSPACE }}` names the workspace. In a workflow, a job without fields names its run by the GitHub run attempt (`job:<name>:github-<run id>-<attempt>`), so both jobs name the same run. An unconnected project's workflow is unchanged.
- Reporting never changes the job's outcome or exit code: a failure is said on stderr, and each request (the OIDC token's too) has its own timeout.
- **`nodrail runs`** shows each run's `JOB` and `OUTCOME` and takes `--job` and `--job-outcome`.
