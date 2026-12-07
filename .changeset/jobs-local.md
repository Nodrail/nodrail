---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

Jobs (preview): declare work under `jobs:` in `nodrail.yaml` and run it on this machine with `nodrail job run <name> [--event <file.json>] [--dry-run]`.

- **`jobs:`** says, per job, what starts it (`on`: `manual`, and `github` events and `schedule`, checked now and run in a later release), where it runs (`runs_on`: `local` now; `github-actions` and `command` are checked and refused), who works (`agent` or `team`), the `host` (`claude-code` or `codex`), the `brief` (a `{{ path }}` template and `fields` that give declared keys their values), `secrets` by name, `timeout_minutes` and `retry`. `nodrail policy lock` refuses a job whose agent, team, host or fields don't match the setup, naming the job; `nodrail plan` notes triggers and runners that don't run yet.
- **`nodrail job run`** runs only from the locked setup and only where the host enforces the locked policy (as `plan --require-active` reads it). It fills the brief by plain substitution (values are untrusted text: one pass, control characters removed, each value and the brief capped; a missing path is an error), names the run `job:<name>:<field values>` and sets each key's `env:` variable so the keys' run limits apply, and starts `claude -p` or `codex exec -` with the brief on stdin. It ends the whole process tree at the timeout, retries as declared, and exits 0 succeeded, 1 failed or stopped, 2 refused (a run limit on the job's key was full, so the host never started), 124 timed out.
- **Run lifecycle:** each attempt records `run.started` (`job`, `trigger`, `attempt`) and `run.finished` (`job`, `attempt`, `outcome`, `exit_code`) in the local run ledger. `nodrail-policy runs` and `nodrail runs query --list` show a run's job and outcome. The SDK adds `jobState`, the jobs schema and brief rendering; `listLeases` takes an optional limit and value to read only the leases on it.
