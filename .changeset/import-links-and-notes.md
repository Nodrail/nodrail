---
"@nodrail/cli": patch
---

`nodrail import` follows a link when where it leads stays inside the project or the folder it is pointed at, so `.claude/agents` files that link into the project come through, each read once. A link that leads elsewhere, loops, or reaches something that isn't a file or folder still stops it, naming the link. A `.md` file without agent frontmatter, such as notes kept beside agents, is skipped and listed instead of stopping the import; `--strict` refuses skipped files. A file outside the hosts' own agents folders is no longer reported as seen twice.
