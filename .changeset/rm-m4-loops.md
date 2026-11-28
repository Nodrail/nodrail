---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

Loop guards and a kill switch for runs (engine level 6). A `guard` entry denies a call repeated with the same input (`repeats`) or a call that keeps failing (`failures`), naming the repeat, and `then: stop_run` stops the run too; watch mode reports `would_deny`. A stopped run denies every call until a person resumes it: `nodrail stop [run] --reason <text>` and `nodrail resume [run]` for local runs, the console for connected ones, which the hook asks on each access check. The run ledger records each action's `input_sha256` and each call's `action.result`. A file with guards compiles to document version 5; files without them compile as before, but locks now record engine level 6, so run `nodrail policy lock` once after upgrading.
