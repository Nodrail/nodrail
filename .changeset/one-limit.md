---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

One run limit: every `run_limit` is the same shape and is counted one way, by (limit, value), on the machine and in the control plane.

```yaml
- run_limit: One task per customer
  id: per-customer
  max_active_runs: 1
  across: project # project (the default) | environment
  per: brief.customer_ref # or key.<name>, a declared key; or leave out
  count: dispatches # runs | sessions | dispatches; implied by per when left out
  missing: deny # skip (the default) | deny
  mode: warn # optional
```

- `per` partitions a limit by any declared key (`key.<name>`) or by a reported, unclassified scalar field of a subagent's brief (`brief.<field>`). With `per: key.<name>` a limit counts live sessions; with `per: brief.<field>` it counts dispatches; with no `per` it counts runs, as released limits always have. `count` sets the unit explicitly. A `brief.*` limit always counts dispatches.
- `missing: deny` refuses a call that has no value for `per`, and says where a value comes from. With `skip`, the default, the call isn't counted.
- The control plane now counts limits on brief fields too. Only a field the team already reports (`report: true`) can be counted by; a connected hook sends it as `brief.<path>=<sha256 of the value>` rather than the value, and the control plane keeps it salted by workspace. A digest is not a secret: a short value's digest can be guessed. The hook gives a dispatch's place back at its outcome. Codex and Copilot dispatches still can't be counted, because the hook doesn't see them end. A limit that counts dispatches refuses them there, or warns in `mode: warn`.
- One lease policy, the same on the machine and in the control plane: each sign of life of a session renews what it holds, at most once a minute. A session's lease runs out 10 minutes after the last one (`ACTIVE_LEASE_SECONDS`), a dispatch's an hour after it (`DISPATCH_LEASE_SECONDS`): a dispatch ends explicitly, so its lease only frees what a crash left, and a long silent tool call inside it keeps its place.
- A dispatch ends at its outcome or at the end of its session's turn: `Stop`, the next `UserPromptSubmit` (an interrupted turn fires no `Stop`), `SessionEnd`, or a resume (`SessionStart` with `source: resume`, which a connected hook now forwards as `resume=1`). A session no longer refuses its own next dispatch after an interrupt or a crash.
- A session refused for a value it moved to gives back the value it held. A session whose key value changes or is dropped gives back the old value at once, on the machine and in the control plane alike.
- Without a control plane, one lease store holds every local lease: `.git/nodrail/leases.json`, with the value only as a digest. Leases an earlier nodrail kept are carried in once, then their files deleted. A store that can't be read names the file to delete; fields a later nodrail adds are read past. `nodrail leases list` and `nodrail leases release <ref> --confirm-ended` show and free them.
- A session whose run key changes keeps its place under a limit that counts runs, on the machine and in the control plane.
- The ledger, telemetry and lease locks now share the hardened process lock, and the Windows handling of pending deletes is kept. A lock marker records its holder's start time as well as its id, so a reused process id doesn't hold it; a lock held for one short step is taken back after 15 seconds whatever its holder's id says. A lock file left by an earlier nodrail is taken over once it is 30 seconds old, only the one observed.

Migration. Every shape below was unreleased, and is removed with no alias. Released limits (`max_active_runs` with `across: project | environment`) compile and count as before.

| Before                                                                  | Now                                                                                          |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `across: key.<name>`                                                    | `per: key.<name>` (`across` stays project or environment)                                    |
| `require_key: true`                                                     | `missing: deny`                                                                              |
| `group_by: { brief: <field>, missing: <m> }`                            | `per: brief.<field>` and `missing: <m>`                                                      |
| access reply `run_limit.key`, `missing_key`                             | `run_limit.value`, `missing_value`                                                           |
| access reply `unsupported_group_by`                                     | Removed: the control plane counts the dispatch                                               |
| `nodrail dispatch list`, `release`                                      | `nodrail leases list`, `release`                                                             |
| `.git/nodrail/leases/key-*.json`, `dispatch-leases.json`                | `.git/nodrail/leases.json`; old leases are carried in once, then their files deleted         |
| SDK `limitKey`, `runLimitGroupBy`, `RunLimitGroupBy`                    | `limitPer`, `limitCount`, `LIMIT_PER`, `runLimitCounts`, `runLimitMissing`, `countedLocally` |
| `run-ledger` `listDispatches`, `releaseDispatchSession`, `DISPATCH_REF` | `listLeases`, `releaseLeases`, `LEASE_REF`                                                   |

Upgrade the control plane in one step, not as a rolling deploy: servers before and after this release count limits differently (reserved windows, or the registry), so running both at once can admit past a limit. Then update hooks, and only then publish a policy with `per`, `count` or `missing`. An earlier server or hook reads the run limit with a strict schema, so it refuses such a policy and fails closed.
