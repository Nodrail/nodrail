---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

A gate can require `externally-verified` evidence by key, age or count (engine level 13): `subject: key.<name>`, `max_age` and `count`. The control plane holds the evidence and judges it by its own clock, so an approval CI sends for an issue opens the gate for that issue's runs, on every machine, and for no other issue's.

- `nodrail evidence submit` sends evidence about a key. `--for <value>` says which value; without it, the CLI reads it from the branch the job runs on, or from the environment. For a key with a `branch:` source, the control plane accepts only the value that the branch in GitHub's signed token gives.
- A requirement the control plane can't answer is unmet, whatever the policy says about `unreachable`. A control plane that doesn't list `evidence.keyed` isn't given such a policy, and a hook that asks one anyway says why the gate stays closed.
- A key a verified requirement reads must be declared `share: cloud`.
- What this machine records (`runtime-observed`) is read here alone, as before.
- When the control plane answers that it doesn't find a requirement, the deny says it can't read it and to run `nodrail apply`, not that the workspace revision isn't published.
