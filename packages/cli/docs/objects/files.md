# Files

A files contract types Markdown files the team keeps in the repository, such as decision records, runbooks or lessons: which folder and file pattern, a [shape](shapes.md) for the YAML front matter, the level-2 sections each file must have, a size limit, and which agents may write them.

**Stability: grammar only** ([Stability tiers](README.md#stability-tiers)). The engine's contract compiler (`@nodrail/sdk`) reads it and checks it, but `nodrail plan` refuses it in `nodrail.yaml` in this release, so nothing enforces it yet. The examples below are checked with the engine's compiler, not with `plan`.

- **Declared in:** the engine's contract grammar, under `files:` (S07).

## Minimal example

```yaml grammar
files:
  adr:
    root: ./docs/adr
    pattern: "*.md"
    sections: [Context, Decision, Consequences]
```

## Full example

```yaml grammar
shapes:
  adr-front:
    properties:
      status: { values: [proposed, accepted, superseded] }
      date: { type: date }
      owner: { type: string, max: 60, optional: true }
files:
  adr:
    root: ./docs/adr
    pattern: "*/*.md"
    frontmatter: adr-front
    sections:
      - Context
      - Decision
      - Consequences
      - { name: Alternatives, optional: true }
    max_bytes: 32768
    writers: [architect]
---
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: architect }
spec: { instructions: ./architect.md }
```

## Fields

| Field                              | Type                                       | Default  | Meaning                                                                                               |
| ---------------------------------- | ------------------------------------------ | -------- | ----------------------------------------------------------------------------------------------------- |
| `files.<name>`                     | object                                     | none     | One kind of file. Give `frontmatter`, `sections` or both.                                             |
| `files.<name>.root`                | a `./` project folder, no `..` or wildcard | required | Where the files are.                                                                                  |
| `files.<name>.pattern`             | a `.md` path below `root`, up to 4 levels  | required | Which files; `*` matches within one folder level, `**` is refused.                                    |
| `files.<name>.frontmatter`         | a shape's name                             | none     | The shape of the leading `---` YAML block. Dates stay quoted text.                                    |
| `files.<name>.sections[]`          | heading text, or an object; at most 30     | `[]`     | The `## ` headings each file must have, matched by exact trimmed text. A name given twice is refused. |
| `files.<name>.sections[].name`     | text, at most 80                           | required | In the object form: the heading.                                                                      |
| `files.<name>.sections[].optional` | boolean                                    | required | Whether it may be left out.                                                                           |
| `files.<name>.max_bytes`           | 1 to 262,144                               | 65,536   | The largest file, UTF-8.                                                                              |
| `files.<name>.writers[]`           | agents' names, at most 50                  | none     | The agents that may write the files.                                                                  |

## How it is enforced

Not yet. When it is, a file is checked as UTF-8 within `max_bytes`; duplicate sections, path traversal and unsafe links are refused; protected `data:` paths stay protected.

## See also

- The engine's [contracts grammar](../../../sdk/docs/contracts.md#s07-files).
