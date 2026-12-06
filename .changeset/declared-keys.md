---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

Declared keys: a team names the values it groups and limits runs by, such as its tracker's `ENG-123`, a customer or a release train, and where each is read from. Nothing is built in.

```yaml
keys:
  issue:
    from: [env:NODRAIL_ISSUE, brief:issue, "branch:([A-Z][A-Z0-9]+-\\d+)"]
    pattern: "[A-Z][A-Z0-9]+-\\d+" # optional
    share: cloud # optional; the default, local, keeps it on the machine
```

- Sources are tried in order and the first that gives a value wins: an environment variable, a dispatch brief's reported, unclassified field (checked when the policy is locked), or a branch expression with exactly one capture group. A name matches `^[a-z][a-z0-9_]{0,31}$`; a value is at most 128 characters of a safe charset and is never used in a path.
- The hook pins each run's value in its ledger as a `run.key` event with its name, value and source; `nodrail-policy runs` shows it.
- Only keys declared `share: cloud` leave the machine: as `nodrail.key.<name>` on reported spans, as `run.keys` with a connected run's decisions and steps, and as `key.<name>` in each access check. `nodrail outcome submit` reads each merged PR's head branch in CI with nodrail.yaml's shared keys' `branch:` sources and sends `keys` with it; the control plane never runs a team's expression.
- Reads filter by `key.<name>=<value>` and group by `key.<name>`: `GET /api/v1/runs`, `/insights/spend` and `/insights/outcomes` (`by=key.<name>`), `/runs/steps` (`group_by=key.<name>`), the MCP tools `list_runs`, `get_spend` and `query_steps`, `nodrail runs --key name=value`, and the console's runs list and reports.
- Run limits count live sessions per value with `across: key.<name>`; `require_key: true` refuses a run with no value. The refusal names `key` and its `holder`, or says `missing_key`. Without a control plane the hook keeps each lease in `.git/nodrail/leases/key-<digest of name=value>.json`.
- `branch:` expressions and `pattern` use a narrow grammar, checked when the policy is locked or published and again wherever one runs: a group may only be made optional (`(...)?`), never repeated, and holds no `|` when it is; quantifiers apply to one character, escape or class; no backreferences or lookarounds; at most 1 repeat with no bound (`*`, `+`, `{n,}`) that can match what follows it, and at most 4 that can't (`[A-Z0-9]+-`, or `\d+` at the end); and the optional parts, ranges and alternatives together stay few. The refusal says what to change.
- The control plane keeps only key names its live policy declares `share: cloud`, whatever a hook, report or CI job sends, and checks each value's length and characters. `nodrail plan` and `apply` refuse a connected project's limit across a key that isn't shared.
- A control plane that doesn't list `run.keys` in its capabilities (`GET /api/v1/runtime/capabilities`; one without the route lists nothing) gets decisions and steps without their keys.

Migration from the built-in issue key, removed before release with no aliases:

| Before                                  | Now                                                      |
| --------------------------------------- | -------------------------------------------------------- |
| `runs.issue_pattern`, `runs.issues`     | `keys: { issue: { from: [...], share: cloud } }`         |
| `nodrail-policy hook --runs`            | Removed: `nodrail apply` carries `keys` in the contracts |
| `across: issue`, `require_issue`        | `across: key.issue`, `require_key`                       |
| `run_limit.issue`, `missing_issue`      | `run_limit.key`, `missing_key`                           |
| `run.issue` ledger events               | `run.key` events                                         |
| `nodrail.issue` span attribute          | `nodrail.key.issue`                                      |
| `run.issue`, `issue=` (connected hook)  | `run.keys`, `key.issue=`                                 |
| `nodrail runs --issue`, MCP `issue`     | `nodrail runs --key issue=ENG-123`, MCP `keys`           |
| `by=issue`, `?issue=` in API reads      | `by=key.issue`, `?key.issue=`                            |
| `issue_key` in run and outcome payloads | `keys`                                                   |

The SDK no longer exports `issueKey()`, `currentIssue()`, `pinIssue()`, `pinnedIssue()`, `ISSUE_KEY`, `issueKeyOf()` or `issueFromBranch()`; use `keyValues`, `extractKey()`, `pinKey()` and `pinnedKeys()` instead.

The `issue` declaration above does what `NODRAIL_ISSUE`, a brief's `issue` and the default branch pattern did. For `runs.issue_pattern: 'gh-(\d+)'` write `"branch:(gh-\\d+)"`; for `runs.issues: false`, declare no key. A ledger with `run.issue` events no longer reads: start the run again (`NODRAIL_RUN`) or remove its ledger file.
