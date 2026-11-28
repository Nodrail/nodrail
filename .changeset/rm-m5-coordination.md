---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

Coordinate parallel agents (engine level 6): `run_limit` (`max_active_runs` per project or environment) and `path_lock` (`exclusive_paths` globs one active run may change) compile to a version 5 document. A connected hook sends each session's heartbeat with its run and session digest, denies a call when a run limit is full, reports the sha256 digests of the repository paths a file change touches, and denies a change to a path another active run holds. Without a control plane the hook denies what they cover and `nodrail plan` refuses them. `nodrail apply` adds the policy hook on SessionStart and SessionEnd for connected projects, and a lock asks for engine level 6 only when its policy uses level 6 syntax.
