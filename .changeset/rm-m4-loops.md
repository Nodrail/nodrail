---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

Loop guards and a kill switch for runs (engine level 6). A `guard` entry denies a call repeated with the same input (`repeats`) or a call that keeps failing (`failures`), naming the repeat, and `then: stop_run` stops the run too; watch mode reports `would_deny`. A stopped run denies every call until a person resumes it: `nodrail stop [run] --reason <text>` and `nodrail resume [run]` for local runs, the console for connected ones, which the hook asks on each access check. The run ledger records each action's `input_sha256` and each call's `action.result`. A file with guards compiles to document version 5; files without them compile as before, but locks now record engine level 6, so run `nodrail policy lock` once after upgrading.

`nodrail apply` installs the outcome hooks (PostToolUse, PostToolUseFailure) for a policy with a `failures` guard even without budgets, so its breaker can trip. On Codex, whose PostToolUse doesn't say whether a call failed, no `action.result` is recorded, so a `failures` guard neither trips nor closes there. A guard with `then: stop_run` tells the agent the run is stopped instead of asking it to retry. Connected, a guard's stop holds on the machine until the control plane confirms it, then is handed over (`run.resumed` with `by: control_plane`). A call whose run key can't be computed is blocked instead of being checked without its run. `nodrail stop <run>` and `nodrail resume <run>` refuse a run the ledger doesn't have, so a typo never reports a stop.
