---
"@nodrail/sdk": minor
---

`nodrail.yaml` takes `links: replace | write-through`, read into the setup as `links` (default `replace`). A Markdown agent file whose frontmatter can't be read and has no `name` or `description` line is now read as not an agent, like a note, instead of as a broken agent file.
