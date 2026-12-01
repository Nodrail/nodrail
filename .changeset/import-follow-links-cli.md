---
"@nodrail/cli": minor
---

`nodrail import --follow-links` reads agents whose `.claude/agents` links lead outside the project, such as a folder beside it, read only. Without it, such a link is skipped and listed with a hint, and the import goes on; a link that loops or leads nowhere is skipped the same way instead of stopping the import. A note whose frontmatter isn't valid YAML and names no agent, and a file over 1 MB, are skipped and listed too; `--strict` still stops on any skipped file. With `links: write-through` in `nodrail.yaml`, `apply` writes through an imported link to the file it led to at import, never anywhere else, and `destroy` puts that file's content back and keeps the link. By default `apply` still replaces the link, and `destroy` now also puts back a link that leads outside the project.
