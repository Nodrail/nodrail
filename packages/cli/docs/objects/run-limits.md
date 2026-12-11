# Run limit

A run limit caps how many runs, sessions or subagent dispatches are active at once: two runs in the project, one session per issue, one dispatch per customer. A call of a run that finds the limit full is denied, naming the run that holds it, and nothing waits: the agent changes course, and retrying works once a slot is free. Use it when several agents work in one repository at once, or to keep two sessions off the same issue.

**Stability: preview.** It works and is tested, and may change in a minor release; the changelog says how. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** a rule file, as an entry with `run_limit:` (engine level 6; `unreachable` needs 10).
- **Counted by:** the control plane, for a project connected with `decide: cloud`. Two kinds also work on one machine without one: a limit across the project that counts sessions or dispatches (`per: key.<name>` or `per: brief.<field>`), kept in `.git/nodrail/leases.json`, and a `mode: warn` limit, which denies nothing.

## Minimal example

One session per issue, on this machine. The issue comes from a [key](keys.md).

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
  - ./policies/limits.yaml
keys:
  issue:
    from: [env:NODRAIL_ISSUE, "branch:([A-Z][A-Z0-9]+-\\d+)"]
```

```yaml policies/limits.yaml
- required_engine_version: 6
- run_limit: One session per issue
  id: solo
  max_active_runs: 1
  per: key.issue
```

## Full example

For a connected project: two runs at a time in the environment, and one session per shared issue key, refusing a call with no issue.

```yaml rules
- required_engine_version: 6
- contracts:
    keys:
      issue:
        from: [env:NODRAIL_ISSUE, "branch:([A-Z][A-Z0-9]+-\\d+)"]
        share: cloud
- run_limit: Two runs at a time
  id: two-runs
  max_active_runs: 2
  across: environment
  mode: deny
- run_limit: One session per issue
  id: one-per-issue
  max_active_runs: 1
  per: key.issue
  count: sessions
  missing: deny
```

## Fields

A run limit has `id`, `title`, `desc` and `enabled` as [every entry](rules.md#every-entry) does, and `override`, which only replaces.

| Field             | Type                               | Default    | Meaning                                                                                                                                                                                                  |
| ----------------- | ---------------------------------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run_limit`       | text, at most 200                  | required   | The limit's unique name.                                                                                                                                                                                 |
| `max_active_runs` | 1 to 1000                          | required   | How many may be active at once (per value, with `per`).                                                                                                                                                  |
| `across`          | `project` or `environment`         | `project`  | Count in the enrolled project, or in the whole environment.                                                                                                                                              |
| `per`             | `key.<name>` or `brief.<field>`    | none       | Count per value of a declared [key](keys.md), or of a field of a subagent's brief (a reported, unclassified scalar some brief declares).                                                                 |
| `count`           | `runs`, `sessions` or `dispatches` | from `per` | What is counted: `per: key.<name>` counts live sessions, `per: brief.<field>` counts dispatches, no `per` counts runs.                                                                                   |
| `missing`         | `skip` or `deny`                   | `skip`     | A call with no value for `per`: not counted, or refused with where a value comes from.                                                                                                                   |
| `mode`            | `deny` or `warn`                   | `deny`     | `warn` lets the call go ahead and writes the same reason as a warning.                                                                                                                                   |
| `unreachable`     | `deny` or `allow`                  | `deny`     | When the control plane can't answer: block the call, or let it go ahead uncounted, recorded in the run ledger. See [When the control plane can't answer](connect.md#when-the-control-plane-cant-answer). |

## How it is enforced

Each session holds its place on a lease that its calls, prompts and stops renew; a session silent for 10 minutes loses it. The control plane's Activity → Live view shows the active runs. Without a control plane, the hook denies every call a limit it can't count covers, and `plan` refuses to activate it. Only keys declared `share: cloud` reach the control plane, so a connected project's `per: key.<name>` needs a shared key.

## Commands

- `nodrail leases list` and `nodrail leases release <ref> --confirm-ended`: the leases held in this clone.
- `nodrail stop <run> --reason <why>` frees what a local run holds; in a connected folder, stop the run in the console (**Activity → Runs**).

## See also

- [Run limits and path locks](../../../sdk/docs/rules.md#run-limits-and-path-locks), [Recipes: one session per ticket](../recipes.md#one-session-per-ticket).
