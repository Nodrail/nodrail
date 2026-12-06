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
- The control plane now counts limits on brief fields too. A connected hook sends each brief field a limit counts by only as `brief.<path>=<sha256>`, never the value itself, and gives a dispatch's place back at its outcome. Codex and Copilot dispatches still can't be counted, because the hook doesn't see them end. A limit that counts dispatches refuses them there, or warns in `mode: warn`.
- Everything a limit counts uses one lease: renewed by each sign of life of its session, at most once a minute, and run out 10 minutes after the last one. A crashed session therefore frees its places without help. An unreleased dispatch lease used to last an hour.
- A session refused for a value it moved to gives back the value it held. A session whose key value changes or is dropped gives back the old value at once, on the machine and in the control plane alike.
- Without a control plane, one lease store holds every local lease: `.git/nodrail/leases.json`, with the value only as a digest. `nodrail leases list` and `nodrail leases release <ref> --confirm-ended` show and free them.
- The ledger, telemetry and lease locks now share the hardened process lock. The lock's holder is a live process, not a file's age, and the Windows handling of pending deletes is kept. A lock file left by an earlier nodrail is taken over once it is 30 seconds old.

Migration. Every shape below was unreleased, and is removed with no alias. Released limits (`max_active_runs` with `across: project | environment`) compile and count as before.

| Before                                                                  | Now                                                                                          |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `across: key.<name>`                                                    | `per: key.<name>` (`across` stays project or environment)                                    |
| `require_key: true`                                                     | `missing: deny`                                                                              |
| `group_by: { brief: <field>, missing: <m> }`                            | `per: brief.<field>` and `missing: <m>`                                                      |
| access reply `run_limit.key`, `missing_key`                             | `run_limit.value`, `missing_value`                                                           |
| access reply `unsupported_group_by`                                     | Removed: the control plane counts the dispatch                                               |
| `nodrail dispatch list`, `release`                                      | `nodrail leases list`, `release`                                                             |
| `.git/nodrail/leases/key-*.json`, `dispatch-leases.json`                | `.git/nodrail/leases.json`; old leases aren't carried over and run out on their own          |
| SDK `limitKey`, `runLimitGroupBy`, `RunLimitGroupBy`                    | `limitPer`, `limitCount`, `LIMIT_PER`, `runLimitCounts`, `runLimitMissing`, `countedLocally` |
| `run-ledger` `listDispatches`, `releaseDispatchSession`, `DISPATCH_REF` | `listLeases`, `releaseLeases`, `LEASE_REF`                                                   |

Upgrade the control plane before publishing a policy with `per`, `count` or `missing`, and update hooks before that too. An earlier server or hook reads the run limit with a strict schema, so it refuses such a policy and fails closed.
