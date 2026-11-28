---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

Coordinate parallel agents (engine level 6): `run_limit` (`max_active_runs` per project or environment) and `path_lock` (`exclusive_paths` globs one active run may change) compile to a version 5 document. A connected hook sends each session's heartbeat with its run and session digest, denies a call when a run limit is full (or when the call's run can't be told), reports the sha256 digests of the repository paths a file change the rules allow touches, with its repository's digest, and denies a change to a path another active run holds in that repository. A call the rules, gates or budgets deny takes no lock. Without a control plane the hook denies what they cover and `nodrail plan` refuses them. `nodrail apply` adds the policy hook on SessionStart, UserPromptSubmit, Notification, Stop and SessionEnd for connected projects (heartbeats that are never refused, so a session waiting on its person stays active and reads idle once it has gone without a tool call past its environment's threshold), and a lock asks for engine level 6 only when its policy uses level 6 syntax.
