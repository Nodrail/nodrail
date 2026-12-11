# Module

A module is a packaged, versioned set of rules files: a playbook for one way of working, such as "a triage agent may label issues and nothing else". Its rules name roles (`triage`, `qa`), not your agents, and it may ask for values, such as your repository. A project imports it by name, gives it its values under `with`, and binds its roles to its own [Agents](agent.md) with a [PolicyBinding](rules.md#policy-and-policybinding-resources). The catalog ships inside `@nodrail/cli`: there is no registry and nothing is downloaded.

**Stability: stable.** It changes only in a major release, with a migration. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** `module.yaml` (`kind: nodrail.module/v1`) at the top of each module version in the catalog, `packages/cli/catalog/<scope>/<name>/<version>/`.
- **Used by:** a project's [`imports`](project.md#fields), as `"@nodrail/<name>"` or `"@nodrail/<name>@<version>"`.
- **Pinned by:** the lock, which records each module's exact version and the SHA-256 of every file in it. A module whose files differ from the lock at the same version is refused.

## Minimal example

Import a module that needs no values:

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
```

## Full example

A module that asks for a repository and names a `triage` role, given the repository and bound to the project's own agent:

```yaml nodrail.yaml
kind: nodrail.project/v1
runtime: claude-code
resources: ./resources.yaml
imports:
  - "@nodrail/read-only"
  - ref: "@nodrail/triage-issues"
    with:
      repository: acme/widgets
```

```yaml resources.yaml
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: sorter }
spec: { instructions: ./sorter.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Team
metadata: { name: issues }
spec: { entry: sorter, members: [sorter] }
---
apiVersion: nodrail.com/v1alpha1
kind: PolicyBinding
metadata: { name: triage }
spec:
  policy: "@nodrail/triage-issues"
  roles:
    triage: sorter
```

```markdown sorter.md
Label new issues and comment when something is missing.
```

That module's own manifest:

```yaml module
kind: nodrail.module/v1
name: "@nodrail/triage-issues"
version: 1.0.0
description: >-
  A triage agent may read issues in your repository, comment on them and
  label them.
parameters:
  repository:
    type: repository
    description: The repository whose issues the agent triages, as owner/name.
imports:
  - policies/triage.yaml
  - policies/limits.yaml
roles:
  triage: Reads, comments on and labels issues; changes nothing else.
```

A rule in the module reads a value with `{ binding: <parameter> }`:

```yaml rules
- required_engine_version: 2
- rule: Label issues
  agent: triage
  tool: github
  operation: issues.label
  resource: { kind: repository, match: exact, value: acme/widgets }
  effect: allow
```

(In the module itself, `value: acme/widgets` is written `value: { binding: repository }`, and the project's `with.repository` fills it.)

## Fields

| Field                           | Type                       | Default  | Meaning                                                                                                   |
| ------------------------------- | -------------------------- | -------- | --------------------------------------------------------------------------------------------------------- |
| `kind`                          | `nodrail.module/v1`        | required | Says the file is a module manifest.                                                                       |
| `name`                          | text, at most 120          | none     | The module's id, such as `@nodrail/triage-issues`.                                                        |
| `version`                       | text, at most 40           | none     | Its version, such as `1.0.0`.                                                                             |
| `description`                   | text, at most 1000         | none     | What it lets agents do, shown by `nodrail add` and the catalog.                                           |
| `parameters.<name>`             | object                     | none     | A value the project must give under `with.<name>`. Until it does, the module is `configuration required`. |
| `parameters.<name>.type`        | `repository`               | required | The value's type. `repository` is one exact `owner/name`; a wildcard or a path is refused.                |
| `parameters.<name>.description` | text, at most 500          | none     | What the value is for.                                                                                    |
| `imports[]`                     | `.yaml` paths, at most 100 | `[]`     | The module's rules files, or a nested module manifest, in order.                                          |
| `roles.<role>`                  | text, at most 500          | none     | Each role the rules name, with what it does. A project binds each to one of its Agents.                   |
| `skills[]`                      | `.md` paths, at most 20    | none     | Guidance shipped with the module. Installing it grants nothing.                                           |

## How it is enforced

A module adds rules like any rules file, in its place in `imports`. A later file can change one of its entries only with `override`, and the review marks a weakened deny or gate with `!`. `nodrail policy lock` refuses a binding that leaves a role the rules use unmapped, maps a role the rules never name, maps two roles to one agent, or maps a role to an agent that isn't on the Team.

## Commands

- `nodrail add @nodrail/<name>` appends the module to `imports` and locks.
- `nodrail policy lock` shows its permissions once it has its values.
- `nodrail policy export --frozen` refuses while a module waits for values.

## The catalog

| Module                        | Roles                                           | Values       |
| ----------------------------- | ----------------------------------------------- | ------------ |
| `@nodrail/read-only`          | none (every agent)                              | none         |
| `@nodrail/open-reviewed-pr`   | `github`, `qa`, `gatekeeper`, `reviewer`, `dev` | `repository` |
| `@nodrail/merge-reviewed-pr`  | `merger`, `qa`, `gatekeeper`, `reviewer`, `dev` | `repository` |
| `@nodrail/triage-issues`      | `triage`                                        | `repository` |
| `@nodrail/dependency-updates` | `deps`, `gatekeeper`                            | `repository` |
| `@nodrail/learnings`          | `curator`                                       | none         |

What each one allows is in [the catalog](../playbooks.md#the-catalog).

## See also

- [Playbooks](../playbooks.md): adding, composing and locking modules.
- [Rules](rules.md): the entries a module's files hold.
