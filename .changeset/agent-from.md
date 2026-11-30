---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

An Agent can be read `from` a host agent file in the project: `from: { path, format }`, with `claude-agent/v1`, `codex-agent/v1` and `copilot-agent/v1`. The file is resolved into the canonical Agent before anything else reads it. Fields set in nodrail.yaml win, and plan names what they replace. The flow is one way: the file is never a place nodrail writes or a file apply recorded, and it is followed through links only inside the project. plan shows each resolved Agent with the file's sha256, and the file is in the lock and the workspace revision. A field the file has that an Agent can't carry is a note, or a problem with `plan --strict` and `apply --strict`.

`nodrail import` now references in-project agent files and skill folders where they are instead of copying them; `--copy` keeps copying. A `.claude/agents` file that is a link is taken over as a link: apply replaces the link itself, never writing through it, and destroy puts it back. `nodrail eject <agent>|--all` writes such an Agent out in full.
