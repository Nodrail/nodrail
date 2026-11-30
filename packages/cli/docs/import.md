# Bring your existing setup (preview)

You already have agents. `nodrail import` reads them, with their skills and MCP servers, from Claude Code, Codex and Copilot, and writes the `nodrail.yaml` that describes them. Your host files stay exactly as they are until you run `nodrail apply`.

```sh
nodrail import            # shows what it would do, then asks
nodrail add @nodrail/read-only
nodrail plan
nodrail apply
```

## What it reads

With no arguments, it reads this folder's own setup:

| Host        | Agents                      | Skills            | MCP servers                             | Left as it is                     |
| ----------- | --------------------------- | ----------------- | --------------------------------------- | --------------------------------- |
| Claude Code | `.claude/agents/*.md`       | `.claude/skills/` | `.mcp.json`                             | `CLAUDE.md`                       |
| Codex       | `.codex/agents/*.toml`      | `.agents/skills/` | `[mcp_servers]` in `.codex/config.toml` | `AGENTS.md`                       |
| Copilot     | `.github/agents/*.agent.md` | `.github/skills/` | `.github/mcp.json`                      | `.github/copilot-instructions.md` |

Point it anywhere else, too:

```sh
nodrail import ~/team/agents                       # a folder, walked
nodrail import --agents "~/work/**/review*.md"     # a glob: *, ** and ?
nodrail import --skills ~/team/skills --mcp ./servers.json
nodrail import --user                              # your own ~/.claude, ~/.codex, ~/.agents, ~/.copilot agents and skills
```

`--agents`, `--skills` and `--mcp` can each be given more than once. A `.md` file is a Claude Code agent, a `.agent.md` file a Copilot one, and a `.toml` file a Codex one. It reads only what you point it at. `--user` reads your agents and skills, never your MCP configs, which hold more than servers.

### Links

A link is followed only when where it leads, its whole chain resolved, stays inside the project or inside the folder you pointed import at. So `.claude/agents/*.md` files that link to `skills/agents/` in the same project come through, each read once however it is reached. A link that leads anywhere else, round in a loop, or to something that isn't a file or folder stops the import, naming the link and where it leads. Nothing outside those folders is read.

import leaves every link as it is, and takes over each agent link as a link. `plan` then says that `apply` replaces the link itself with the file it writes, never writing through it, and to edit the file the link led to; `destroy` puts the link back. A host folder that is itself a link, such as a linked `.claude/skills/<skill>`, isn't taken over: `apply` never writes through it, so `plan` lists its files as conflicts until you remove the link.

### Notes beside your agents

A `.md` file with no frontmatter, or with frontmatter that has neither a `name` nor a `description`, isn't an agent: notes, archives and references kept beside agents are skipped and listed under **Skipped (not an agent)**. `--strict` stops when any file is skipped, so point import at the agent files alone. Frontmatter that isn't valid YAML still stops the import, naming the file.

## Agents read where they are

An agent file already in the project, outside the folders nodrail writes (for example `skills/agents/reviewer.md`, or what a `.claude/agents` link leads to), isn't copied: its Agent is written with `from`, and `plan` reads that file each time. Keep editing it there. The same goes for a skill folder in the project outside those folders: the Agent names it where it is. Files from outside the project, and agent files inside `.claude/agents`, `.codex/agents` or `.github/agents` themselves, are copied in as below. `--copy` copies everything, as import did before `from`. See [an Agent read from a host file](playbooks.md#give-the-roles-to-your-agents-preview) and `nodrail eject` to write one out in full later.

## What it writes

- `nodrail.yaml`, with the hosts it found (`runtime` or `runtimes`), the resources and the connections.
- `agents/agents.yaml`: an `Agent` for each agent, and a `Team` named `imported` with all of them as members, no handoffs and no `entry`, so your sessions start as your own, as they did.
- `agents/<name>.md`: each agent's instructions, exactly as written.
- `agents/skills/<skill>/`: each skill an agent preloads, copied.

`--into <folder>` puts them somewhere else. Everything `nodrail.yaml` names is a file in the project, so a folder outside it, or your user folders, are copied in, never referenced. It won't write over a `nodrail.yaml` or another file that is already there with other content unless you pass `--force`.

Each agent keeps its `description`, instructions, `model`, `effort`, `tools`, `disallowedTools` and the skills it preloads. See [host-native limits](playbooks.md#give-the-roles-to-your-agents-preview) for how each host takes them.

## The same agent on several hosts

An agent with the same name on several hosts becomes one `Agent`. Each field is compared only between the hosts that can say it: Codex has no tool list, and Copilot has no effort, so their silence isn't a difference. Copilot's tool names (`read`, `search`, `execute`, `server/tool`…) are read as Claude Code's (`Read`, `Grep` and `Glob`, `Bash`, `mcp__server__tool`), which Copilot also takes.

When they differ, import shows both files and stops. Make them agree, or choose with `--prefer claude`, `--prefer codex` or `--prefer copilot`: the plan then says which field came from where. Two agents of the same name on the same host, say one in the project and one you pointed at, always stop it, naming both files.

## What it can't carry

Every field, file or server Nodrail has no place for is listed under **Can't carry over**, never dropped quietly. `--strict` stops when there is any. For example:

- a field such as `color`, `permissionMode`, `maxTurns`, `hooks` or Codex's `sandbox_mode`;
- a remote MCP server: a Nodrail connection runs a local command;
- an MCP server no agent's tools name: a connection lists the tools agents may call (`mcp__<server>__<tool>`), so add it under `connections` with its operations;
- a value written into an MCP server's `env`: it is never copied, and the connection reads the variable of the same name from your environment;
- a skill no agent preloads: it stays where it is, the host keeps offering it, and your policy decides who may load it.

## Your host files, after apply

import changes none of your host files. It records the agent files, skills and `.mcp.json` servers `nodrail.yaml` now describes in `.nodrail/adopted.json`, with a copy of each in `.nodrail/adopted/`. Then:

- `plan` marks each of those agent files `~`: apply rewrites it from `nodrail.yaml`, with a header naming its source. Its fields and instructions stay the same. The skills it copied are `=`, unchanged. No file is `!` because import took it over.
- `apply` writes them, and owns them from then on.
- `destroy` puts each file and server entry back as it was before import, from its copy.

A file in a host's own agents folder that apply would write elsewhere, such as an agent file whose name isn't its agent's name, stays where it is, and import says the host would see both until you remove it. A file outside the hosts' folders, such as one in `skills/agents/`, isn't read by any host, so it isn't listed.
