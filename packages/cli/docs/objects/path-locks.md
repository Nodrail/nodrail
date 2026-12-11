# Path lock

A path lock lets only one active run change the files that match its globs, such as database migrations or a generated client, so two agents working at once never edit them both. The first run whose allowed edit touches a matching path takes the lock and holds it while it is active; another run's change to those files is denied, naming the run that holds it.

**Stability: preview.** It works and is tested, and may change in a minor release; the changelog says how. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** a rule file, as an entry with `path_lock:` (engine level 6).
- **Enforced by:** the hook, which matches paths on the machine, with the lock held in the control plane. A project needs `connect.decide: cloud`; without one, the hook denies every change a path lock covers and `plan` refuses to activate it. When the control plane can't answer, a change a path lock covers is always blocked: a path lock can't be marked `unreachable: allow`.

## Minimal example

```yaml rules
- required_engine_version: 6
- path_lock: Migrations one run at a time
  id: migrations
  exclusive_paths: ["apps/web/src/server/db/migrations/**"]
```

## Full example

```yaml rules
- required_engine_version: 6
- path_lock: Generated client
  id: generated-client
  title: Generated API client
  desc: Two runs regenerating the client at once produce conflicts nobody can merge.
  exclusive_paths:
    - "packages/client/src/generated/**"
    - "openapi/*.json"
```

## Fields

A path lock has `id`, `title`, `desc` and `enabled` as [every entry](rules.md#every-entry) does, and `override`, which only replaces.

| Field               | Type                      | Default  | Meaning                                                                                   |
| ------------------- | ------------------------- | -------- | ----------------------------------------------------------------------------------------- |
| `path_lock`         | text, at most 200         | required | The lock's unique name.                                                                   |
| `exclusive_paths[]` | repository-relative globs | required | The files one run at a time may change: `*`, `?`, `[...]`, braces and `**` for any depth. |

## How it is enforced

A path lock is checked after the rules, gates and budgets, on Edit, Write, MultiEdit, NotebookEdit and `apply_patch`. A run holds a lock only for a change it made or is about to make: a change that never happened gives it back. Only lock ids, run keys and SHA-256 digests of paths and repositories reach the control plane, never a path or a file's content.

## Commands

- Stopping the run that holds a lock, in the console (**Activity → Runs**) or with `PATCH /api/v1/runs/{id}/stop`, releases it; so does the run's end.

## See also

- [Run limits and path locks](../../../sdk/docs/rules.md#run-limits-and-path-locks).
