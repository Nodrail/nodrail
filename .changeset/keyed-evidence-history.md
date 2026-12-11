---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

Gates on fresh evidence by history (engine level 10). Evidence can be about a declared key (`subject: key.issue`), so "an approval for this issue" is a result the check runner or `nodrail evidence run` records for the run's own value. A check with `subject: none` reads it from `NODRAIL_KEY_<NAME>`. An evidence requirement takes `max_age` ("newer than 1h") and `count` ("two passing runs on this revision"). Each deny for missing or stale evidence now names what produces it: the MCP tool `nodrail_run_check` for a check's evidence, `nodrail evidence run` for other local evidence, and `nodrail evidence submit` with its flags for CI.
