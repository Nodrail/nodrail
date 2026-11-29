---
"@nodrail/cli": minor
---

`nodrail mcp` reads the one console: `get_run_overview` (a run's measured usage by model, stop, live sessions, PR outcome, where telemetry budgets stand for it, what its loop guards did and the runs that changed the same files), `get_spend` (measured spend by model, person, project or agent), `list_active_runs` (runs with a live session, idle or not, their conflicts and a merge order), `list_pr_outcomes` (merged PRs with whether they survived and their run's cost) and `get_dashboard` (spend today, cost per surviving PR, active, stuck and stopped runs, conflicts). All five only read; stopping, resuming and pausing stay with a person in the console.
