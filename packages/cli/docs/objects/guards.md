# Loop guard

A loop guard notices an agent stuck repeating itself, the same call with the same input again and again or the same failing call, and denies the repeat with a reason that names it, so the agent changes course. With `then: stop_run` it also stops the run, so every later call in it is denied until a person resumes it. A guard only ever denies.

**Stability: preview.** It works and is tested, and may change in a minor release; the changelog says how. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** a rule file, as an entry with `guard:` (engine level 6).
- **Judged by:** the hook, against the run ledger, or the control plane for a call submitted in a run.

## Minimal example

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
  - ./policies/guards.yaml
```

```yaml policies/guards.yaml
- required_engine_version: 6
- guard: Same call again and again
  id: no-repeats
  repeats: 5
```

## Full example

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
  - ./policies/guards.yaml
```

```yaml policies/guards.yaml
- required_engine_version: 6
- guard: Builder loops on the shell
  id: builder-loop
  repeats: 4
  tool: shell
  operation: command.run
  step_agent: dev
  then: stop_run
- guard: Failing call breaker
  id: breaker
  failures: 3
```

## Fields

A guard has `id`, `title`, `desc` and `enabled` as [every entry](rules.md#every-entry) does, and `override`, which only replaces. Set exactly one of `repeats` or `failures`.

| Field        | Type                   | Default         | Meaning                                                                                                                                                          |
| ------------ | ---------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `guard`      | text, at most 200      | required        | The guard's unique name.                                                                                                                                         |
| `repeats`    | whole number, 2 to 100 | none            | Allow this many identical calls in a row by one agent; deny the next.                                                                                            |
| `failures`   | whole number, 2 to 100 | none            | After this many identical calls in a row that the host said failed, deny the next identical call. Never trips on Codex, which doesn't say whether a call failed. |
| `tool`       | a tool's name          | every tool      | Only watch this tool's calls.                                                                                                                                    |
| `operation`  | an operation's name    | every operation | Only watch this operation.                                                                                                                                       |
| `step_agent` | an agent's name        | every agent     | Only watch this agent's steps.                                                                                                                                   |
| `then`       | `deny` or `stop_run`   | `deny`          | `deny` refuses the repeat; `stop_run` also stops the run until a person resumes it.                                                                              |

**Identical** means the same tool, operation, resource and parameters, compared by the call's SHA-256 digest; wording a host adds around a call, such as a Bash call's `description`, doesn't count. **In a row** means one agent's consecutive calls; denied attempts count too.

## How it is enforced

The guard is judged with the run's history, under the run's lock, like gates and budgets, so two calls at once can't both slip past it. In watch mode a guard's deny is reported as `would_deny` and never stops a run. `apply` installs the outcome hooks a `failures` guard needs.

## Commands

- `nodrail resume [<run>]` resumes a run a guard stopped; `nodrail stop [<run>] --reason <why>` stops one by hand. In a connected folder, stop and resume in the console instead.
- `nodrail policy runs show <run>` shows the run's calls and their `input_sha256`.

## See also

- [Loop guards](../../../sdk/docs/rules.md#loop-guards), [Stopping a run](../cli.md#stopping-a-run).
