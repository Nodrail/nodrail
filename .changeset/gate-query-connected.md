---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

In a project connected with `decide: cloud`, the control plane now counts the saved query a gate requires (`requires[].query`, preview), so a review finished on one machine opens the gate on another.

- The count covers the steps that every machine of the project sent in that environment. The hook no longer reads its own run ledger for such a gate in a connected project, not even when the control plane doesn't answer: the gate holds, and the deny says whether the control plane was unreachable, doesn't offer `gate.query`, or couldn't count the query within its limits.
- The hook asks by the gate's id, the requirement's position and the run's value of the key. It sends nothing about the command.
- `plan`, `apply`, `rules push` and the MCP `publish_rules` tool refuse a gate whose query reads a key that isn't `share: cloud`, or a receipt field that stays on the machine, and name it.

The control plane must list `gate.query`; `apply` refuses to publish the gate to one that doesn't. An older hook still decides such a gate from its own ledger, so update every machine.
