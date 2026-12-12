---
"@nodrail/cli": patch
---

`nodrail destroy` puts a `.claude/settings.json` or `.mcp.json` you already had back byte for byte, when it wasn't edited since `apply`. An edited one keeps your edits, with only Nodrail's entries taken out. `apply` keeps the first copy in `.nodrail/originals/`, which git ignores.
