# Project (`nodrail.yaml`)

The project is the root object: one `nodrail.yaml` at the top of a repository. It says what the policy is made of (`imports`), where the agents and teams are declared (`resources`), which hosts to set up (`runtime` or `runtimes`), and holds every other object on these pages as a top-level key. `nodrail plan` reads it, with the files it names, and `nodrail apply` sets the hosts up from it. Its lock, `nodrail.lock.yaml`, is written by `nodrail` and committed next to it.

**Stability: stable.** It changes only in a major release, with a migration. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** `nodrail.yaml`, at the repository's root. A file it imports may be another manifest with `kind: nodrail.project/v1` and its own `imports`, but only the root may set up hosts.
- **Read by:** `nodrail policy lock`, `plan`, `apply`, `status` and `destroy`.
- **Needs:** at least one import that holds rules, or `plan` says "The project has no rules yet".

## Minimal example

A policy only: the read-only starter rules, no agents, nothing set up on a host.

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
```

## Full example

A team set up on Claude Code and Codex, with a catalog module, a rules file of the team's own, and the versions it was tested with.

```yaml nodrail.yaml
kind: nodrail.project/v1
id: 6a1f0c2e-1b3d-4e5f-8a9b-0c1d2e3f4a5b
runtimes: [claude-code, codex]
team: release
resources: ./resources
imports:
  - "@nodrail/read-only"
  - ./policies/team.yaml
start: false
tested:
  nodrail: 0.13.1
  node: 22.22.3
  claude-code: 2.1.328
  codex: 0.170.0
```

```yaml resources/team.yaml
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: lead }
spec:
  description: Plans the change and hands it to the builder.
  instructions: ./lead.md
---
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: builder }
spec:
  description: Makes the change.
  instructions: ./builder.md
---
apiVersion: nodrail.com/v1alpha1
kind: Team
metadata: { name: release }
spec:
  entry: lead
  members: [lead, builder]
  handoffs:
    - { from: lead, to: builder }
```

```markdown resources/lead.md
Plan the change, then start the builder with what to do.
```

```markdown resources/builder.md
Make the change you were given and say what you changed.
```

```yaml policies/team.yaml
- rule: Run the tests
  command: pnpm test
  effect: allow
```

## Fields

| Field                   | Type                                | Default                     | Meaning                                                                                                                                                                                                                                                                        |
| ----------------------- | ----------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `kind`                  | `nodrail.project/v1`                | required                    | Says the file is a project manifest. A catalog module's manifest says `nodrail.module/v1` instead ([modules](modules.md)).                                                                                                                                                     |
| `id`                    | UUID                                | none                        | The project's stable id for reports: the same in every clone and after a rename. Make one once (`uuidgen`) and commit it; `nodrail connect` adds one when it is missing.                                                                                                       |
| `imports`               | list, at most 200                   | `[]`                        | What the policy is made of, compiled in this order: a catalog module (`"@nodrail/read-only"`, optionally `@<version>`), a rules file (`./policies/x.yaml`) or another project manifest. A later file changes an earlier one only with `override` ([rules](rules.md#layering)). |
| `imports[].ref`         | text                                | required in the object form | The same reference as the plain form, when the import takes values.                                                                                                                                                                                                            |
| `imports[].with.<name>` | text, at most 200 characters        | none                        | A value a module asks for, such as `repository: acme/widgets` ([modules](modules.md#fields)). A module waiting for one is `configuration required`.                                                                                                                            |
| `runtime`               | `claude-code`, `codex` or `copilot` | none                        | The one host `plan` and `apply` set up. Without `runtime` or `runtimes`, nothing is set up on a host: the project is a policy only.                                                                                                                                            |
| `runtimes[]`            | list of those hosts                 | none                        | Several hosts one file sets up; `nodrail plan --runtime <host>` and `apply --runtime <host>` pick one.                                                                                                                                                                         |
| `team`                  | a Team's name                       | the only Team               | The [Team](team.md) a session starts as. Needed only when the resources declare more than one.                                                                                                                                                                                 |
| `resources`             | `./` path, or a list of at most 50  | none                        | Resource files, or folders whose `.yaml` files are all resources: [Agents](agent.md), [Teams](team.md), [Policies and PolicyBindings](rules.md#policy-and-policybinding-resources).                                                                                            |
| `start`                 | boolean                             | `false`                     | After `apply` in an interactive terminal, start the host's session in the project, as the Team's entry agent.                                                                                                                                                                  |
| `links`                 | `replace` or `write-through`        | `replace`                   | What `apply` does with a host agent file that `nodrail import` took over as a link: put its own file where the link is (`replace`), or write through the link to the file it led to (`write-through`). See [import](../import.md).                                             |
| `tested`                | object                              | none                        | The exact versions the project was tested with (proposed). `plan` marks any other version `?`, unverified, and still lets `apply` go ahead.                                                                                                                                    |
| `tested.nodrail`        | exact version, such as `0.13.1`     | none                        | The `nodrail` CLI.                                                                                                                                                                                                                                                             |
| `tested.node`           | exact version                       | none                        | The Node.js running `nodrail`.                                                                                                                                                                                                                                                 |
| `tested.claude-code`    | exact version                       | none                        | Claude Code.                                                                                                                                                                                                                                                                   |
| `tested.codex`          | exact version                       | none                        | Codex.                                                                                                                                                                                                                                                                         |
| `tested.copilot`        | exact version                       | none                        | GitHub Copilot CLI.                                                                                                                                                                                                                                                            |

Every other top-level key is an object of its own: [connections](connections.md), [plugins](plugins.md), [shapes](shapes.md), [receipts](receipts.md), [evidence](evidence.md), [keys](keys.md), [checks](checks.md), [jobs](jobs.md), [notifications](notifications.md), [queries](queries.md), [telemetry](telemetry.md), [observe](observe.md) and [connect](connect.md). A key the schema doesn't know is an error that names it, never ignored.

## The lock

`nodrail policy lock` writes `nodrail.lock.yaml`: the exact version of each catalog module, the SHA-256 of every file the setup is made from, the values each module was given, the import order, the digest of the effective policy and the policy last reviewed, and the [contracts' digests](shapes.md#in-nodraillockyaml-contracts) when the project declares any. `plan`, `apply` and `policy export --frozen` refuse a project that differs from its lock until it is locked again, so every change to the setup is a reviewed change to two committed files.

## Commands

- `nodrail add <module | ./file.yaml>` appends an import and locks.
- `nodrail policy lock` locks and shows what changed in the permissions.
- `nodrail plan [--runtime <host>]` shows what `apply` would set up. It only reads.
- `nodrail apply` writes the host files, installs the hook and, with `connect`, publishes the policy.
- `nodrail status` and `nodrail destroy` show and remove what `apply` set up.

## See also

- [Playbooks](../playbooks.md): modules, the lock and composing files.
- [CLI reference](../cli.md#plan-preview): every file `plan` and `apply` write per host.
- [How Nodrail works](../concepts.md).
