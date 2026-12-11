---
"@nodrail/cli": minor
"@nodrail/sdk": minor
---

A failure policy for connected projects. By default a connected call the control plane can't answer is still blocked. Now a rule file can mark run limits, and budgets the control plane counts (`across: environment`, or telemetry), with `unreachable: allow` (engine level 11):

- While the control plane can't answer (no network, a time-out, an HTTP 5xx), a call those entries cover goes ahead uncounted. Every run limit that can deny, and every shared budget the call needs, must say `allow`.
- Stops and pauses can't be marked. A call goes ahead without an answer only within 30 seconds of the control plane last saying its run isn't stopped and its agent isn't paused. Path locks always block.
- The run ledger records each such call as a new `run.unreachable` entry, naming what it went past. `nodrail runs audit` lists these calls and `nodrail status` shows the last one. Readers from before this release skip the entry.
- A breaker: after one unanswered request, the hook doesn't ask again for 10 seconds, so calls aren't each slowed by a time-out. It is kept in `~/.nodrail/reach/`.
- `plan` and `policy lock` list each entry that newly goes ahead unanswered. A lock with one asks for engine level 11.
