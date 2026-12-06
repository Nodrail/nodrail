# Instructions for coding agents

These apply to every change in this repository, whoever or whatever makes it.

## Design rule: declare anything

Read [docs/design/declare-anything.md](docs/design/declare-anything.md) before
changing behaviour. In short:

- Teams declare their data and rules in `nodrail.yaml`. Nodrail provides the
  engine that enforces them and the adapters that connect hosts and tools.
- Never reserve a field name, special-case a value, or ship a built-in pattern.
  Field names and values come from the team's declarations.
- Extend an existing primitive (shape, source, key, gate, limit, budget, read)
  instead of adding a feature-specific config key, ledger event, column,
  endpoint or MCP tool.
- Host and tool specifics live only in adapters, which emit general events
  and never decide policy.
- A request from one team becomes a documented recipe, unless a primitive or
  adapter is genuinely missing.
- If `packages/sdk/tests/surface.test.ts` fails, you added to the public
  surface. Justify it against the design rule in the pull request; don't just
  update the snapshot.

## Working in this repository

Follow [CONTRIBUTING.md](CONTRIBUTING.md): focused pull requests, Conventional
Commit titles, signed-off commits, a test for changed behaviour and a
changeset for user-facing package changes.
