<!--
Title: type(scope): summary, at most 72 characters.
  fix(engine): match secret names case-insensitively
  feat(client)!: guard MCP tools in place
Types: feat, fix, perf, refactor, docs, test, build, ci, chore, revert.
Lowercase summary in the imperative, no full stop. ! marks a breaking change.
Guide: https://github.com/Nodrail/.github/blob/main/CONTRIBUTING.md
-->

## Why

<!-- The problem, or the issue this closes (Closes #123). -->

## What changed

## How it was checked

<!-- Commands run and what they showed. -->

## Risk and rollback

<!-- What could go wrong, and how to undo it. "None" is a fine answer. -->

- [ ] Follows [Declare anything](https://github.com/Nodrail/nodrail/blob/main/docs/design/declare-anything.md): no reserved names or values; new surface extends a primitive or adds an adapter
- [ ] Tests cover the change; a way around a rule is replayed exactly
- [ ] Docs, changelog or changeset updated if users would notice
- [ ] No secrets, personal details or internal links
- [ ] I signed off my commits under the DCO
