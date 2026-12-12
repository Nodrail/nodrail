---
"@nodrail/cli": minor
---

`nodrail import --plugin` copies the plugin's skills that no agent preloads to `.claude/skills/`, so they stay once the plugin is uninstalled. It lists each with its files, and names what it leaves out.

Import no longer copies a skill from outside the project's own host folders that has `hooks`, `allowed-tools` or commands of its own, also one an agent preloads: it lists what each has, and `--allow-skill <name>` copies it. A plugin whose manifest names a path outside its folder stops the import. Names in the output are escaped.
