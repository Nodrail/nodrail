---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

Rules can judge any word of a command, and every push guard uses it.

- **`op: matches`** (engine version 8): a condition that holds when a text, or any text of a list, fits a pattern or any of a list of up to 50 (`*`, `?`, `[…]`, `[!…]`; case kept; matched in linear time, never by a regular expression). `{ field: …, op: matches, list: name }` reads the patterns from a list as one condition. A file using it needs `required_engine_version: 8`, so an older engine refuses it rather than ignore the condition; rendered policies say so too.
- **`words`:** for a simple shell command (`command.run`), the engine reads its words, as its program gets them, from the command itself, whatever a caller sends; each part of a chain gets its own. With `command: { prefix: git push }`, a rule now judges an option or refspec wherever it is in the command.
- **One push guard, shared:** the `repo-work` starter pack, `@nodrail/learnings` and the new **`@nodrail/dependency-updates` 1.0.1** deny any push with an option (`-*`: force, delete, mirror, all, tags, prune, push options and git's shortened spellings), a forced or mapped refspec (`+feat`, `feat:main`, `HEAD:refs/heads/main`, `:main`), `main`, `master`, `HEAD`, `@…`, or a full ref name, anywhere in it, from one list (`PUSH_GUARD_WORDS`, `pushGuardRules` in `@nodrail/sdk/yaml`). What is left is `git push origin <branch>…`. Before, a rule read how the command started, so `git push origin feat:main`, `git push origin feat --force` and `git push origin -d main` were allowed. `@nodrail/dependency-updates` 1.0.0 stays as published; `nodrail add` takes 1.0.1. Rules read words, not what the remote does: protect the default branch on GitHub with a ruleset that blocks deletion and force pushes and requires a pull request.
