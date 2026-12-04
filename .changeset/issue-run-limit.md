---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

A run limit can count sessions per issue: `across: issue` lets at most `max_active_runs` live sessions work on one issue (`ENG-123`) at once, whatever their branch, so a second session on the same branch is refused too. The refusal names the issue, the run of the oldest live session, when it was last active, and how to free it (stop it in the console, or locally with `nodrail stop <run>`; end its session; or wait for its 10-minute lease to run out). A run with no issue key isn't counted; `require_issue: true` refuses it instead. Any run limit takes `mode: warn`, which lets the call through and writes the same reason as a warning (and tells a session at its start).

Without a control plane, a limit per issue no longer denies every call: the hook keeps each session's lease on its issue in `.git/nodrail/leases/` (renewed on every sign of life, written atomically, taken over after 10 minutes, never held longer whichever way the clock moves, given back at `SessionEnd` or when the session's run moves to another issue, and let go when the run is stopped), and `nodrail apply` adds the session hooks for it. `nodrail plan` accepts limits per issue and limits that only warn on an unconnected project; other run limits and path locks still need a connection. The SDK exports `ACTIVE_LEASE_SECONDS`, `runLimitModes` and `runLimitScopes`.

A connected hook reads the access check's `run_limit` with `issue`, `holder` and `missing_issue`, and its new `run_limit_warning`; a control plane from before this refuses a policy with `across: issue` or `mode`, so update the control plane first.

The lock file a hook holds while it changes a run's ledger is taken back from a dead hook by one taker only: two hooks that both found it stale could each remove the other's fresh lock and hold it together. A lock left with a time far ahead is now taken back too, and a hook removes only its own lock.
