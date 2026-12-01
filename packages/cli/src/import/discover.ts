import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { HOST_NAMES, type Runtime } from "../setup/state.ts";
import { CliError } from "../io.ts";
import {
  claudeAgent,
  codexAgent,
  codexConfig,
  copilotAgent,
  isNotAgent,
  jsonServers,
  type FoundAgent,
  type FoundServer,
} from "./hosts.ts";
import {
  anywhere,
  kindAt,
  pointedFiles,
  readSource,
  realRoot,
  showPath,
  skipping,
  walk,
  type Roots,
  type Skipped,
  type SourceFile,
} from "./sources.ts";

/** A skill folder found, with its files by path inside it. */
export type FoundSkill = {
  name: string;
  from: string;
  /** Its folder in the project, when it was read from there. */
  place: string | null;
  /** Its real folder in the project, links followed, or null when outside. */
  real: string | null;
  files: { path: string; content: Buffer }[];
};

/** A host file read and left as it is, which hosts keep reading. */
export type KeptFile = { from: string; why: string };

export type Found = {
  /** The hosts whose setup was found, in a stable order. */
  hosts: Runtime[];
  agents: FoundAgent[];
  skills: FoundSkill[];
  servers: FoundServer[];
  kept: KeptFile[];
  /** Files that can't be read as what they were taken for. */
  unreadable: string[];
  /**
   * Files left out, each with why: Markdown beside the agents that isn't an
   * agent, such as notes; a link not followed; a file over 1 MB.
   */
  skipped: string[];
  /** What import read through a link, and what that means for apply. */
  notes: string[];
  /** Codex's project config, when it holds more than MCP servers. */
  codexConfigOther: { from: string; keys: string[] } | null;
};

export type ImportSources = {
  root: string;
  home: string;
  env: Record<string, string | undefined>;
  /** Folders or globs of agent files, besides the hosts' own places. */
  agents: string[];
  skills: string[];
  mcp: string[];
  /** Also the person's own user-level agents and skills. */
  user: boolean;
  /** Follow a link wherever it leads, read only, not only inside the roots. */
  followLinks?: boolean;
};

/** Each host's project places, as the hosts document them. */
const PROJECT = {
  "claude-code": {
    agents: ".claude/agents",
    skills: ".claude/skills",
    mcp: ".mcp.json",
    kept: ["CLAUDE.md", ".claude/CLAUDE.md"],
  },
  codex: {
    agents: ".codex/agents",
    skills: ".agents/skills",
    mcp: ".codex/config.toml",
    kept: ["AGENTS.md", "AGENTS.override.md"],
  },
  copilot: {
    agents: ".github/agents",
    skills: ".github/skills",
    mcp: ".github/mcp.json",
    kept: [".github/copilot-instructions.md"],
  },
} as const;

/** The project file apply writes an agent to, on its host. */
export const agentPlace = (host: Runtime, name: string) =>
  host === "claude-code"
    ? `.claude/agents/${name}.md`
    : host === "codex"
      ? `.codex/agents/${name}.toml`
      : `.github/agents/${name}.agent.md`;

/** Which host's agent a file is, by its name. */
function agentHost(path: string): Runtime | null {
  if (path.endsWith(".agent.md")) return "copilot";
  if (path.endsWith(".md")) return "claude-code";
  if (path.endsWith(".toml")) return "codex";
  return null;
}

const READERS = {
  "claude-code": claudeAgent,
  codex: codexAgent,
  copilot: copilotAgent,
} as const;

const ORDER: Runtime[] = ["claude-code", "codex", "copilot"];

const isInside = (full: string, root: string) =>
  full === root || full.startsWith(`${root}/`) || full.startsWith(`${root}\\`);

/** Whether a file in a host's agents folder is that host's agent. */
const isAgentOf = (host: Runtime, file: string) =>
  host === "copilot" ? file.endsWith(".md") : agentHost(file) === host;

/** What one `nodrail import` has read so far; each file read once. */
class Discovery {
  readonly found: Found = {
    hosts: [],
    agents: [],
    skills: [],
    servers: [],
    kept: [],
    unreadable: [],
    skipped: [],
    notes: [],
    codexConfigOther: null,
  };
  private readonly seen = new Set<string>();
  /** The project's real path: links may always lead inside it. */
  private readonly real: string;
  private readonly roots: Roots;

  constructor(private readonly input: ImportSources) {
    this.real = realRoot(input.root);
    this.roots = input.followLinks
      ? [this.real, anywhere(this.real)]
      : [this.real];
  }

  /** A file left out, listed once with why. */
  private readonly skip = (skipped: Skipped) => {
    const line = skipped.shown(this.shown);
    if (!this.found.skipped.includes(line)) this.found.skipped.push(line);
  };

  /** What is at a path; null, and listed, when it is a link not followed. */
  private kind(full: string, roots: Roots = this.roots) {
    return skipping(
      () => kindAt(full, roots),
      (skipped) => {
        this.skip(skipped);
        return null;
      },
    );
  }

  /** Whether a project path is reached through a link, at any step. */
  private linked(full: string, rel: string) {
    return realpathSync(full) !== join(this.real, rel);
  }

  /** A path's real place in the project, `/`-separated; null when outside. */
  private realIn(full: string) {
    const inside = relative(this.real, realpathSync(full));
    if (inside === "" || inside.startsWith("..") || inside.includes(`:${sep}`))
      return null;
    return inside.split(sep).join("/");
  }

  /** Whether only the last step is a link, the folders above it real. */
  private lastIsLink(full: string, rel: string) {
    return (
      lstatSync(full).isSymbolicLink() &&
      realpathSync(dirname(full)) === dirname(join(this.real, rel))
    );
  }

  /** How a path is shown: from the project as given, or as its real path. */
  shown = (full: string) => {
    const shown = showPath(full, this.input.root, this.input.home);
    return isAbsolute(shown)
      ? showPath(full, this.real, this.input.home)
      : shown;
  };

  host(name: Runtime) {
    if (!this.found.hosts.includes(name)) this.found.hosts.push(name);
  }

  /** Each file once, by where its links lead, however it was reached. */
  private once(full: string) {
    const real = realpathSync(full);
    if (this.seen.has(real)) return false;
    this.seen.add(real);
    return true;
  }

  /**
   * Where apply writes the agent, when it was read from there: a link
   * itself is taken over, a file reached through a linked folder isn't.
   */
  private place(agent: FoundAgent, full: string, kind: Runtime) {
    const rel = isInside(full, this.input.root) ? this.shown(full) : null;
    const place = agentPlace(kind, agent.name);
    agent.real = this.realIn(full);
    agent.place = rel === place ? rel : null;
    if (agent.place !== null && this.lastIsLink(full, agent.place))
      // A link itself is taken over: apply replaces it, destroy puts it back.
      this.found.notes.push(
        agent.real === null
          ? `${place} is a link to ${this.shown(realpathSync(full))}, outside the project, read only: apply replaces the link with the file it writes, and nodrail destroy puts the link back. With links: write-through in nodrail.yaml, apply writes through the link to that file instead, and destroy puts its content back`
          : `${place} is a link to ${agent.real}: apply replaces the link with the file it writes, and nodrail destroy puts the link back. Edit ${agent.real}, not ${place}`,
      );
    else if (agent.place !== null && this.linked(full, agent.place)) {
      // apply never writes through a link: the file stays the person's.
      agent.place = null;
      this.found.notes.push(
        `${place} is reached through a linked folder, to ${showPath(realpathSync(full), this.real, this.input.home)}. apply never writes through a link, so plan lists it as a conflict until you remove the link; ${agent.name} is imported from what it leads to`,
      );
    }
    // Only a file the host itself reads beside apply's own is seen twice.
    const hostFolder = `${PROJECT[kind].agents}/`;
    if (rel !== null && rel !== place && rel.startsWith(hostFolder))
      agent.losses.push(
        `${rel}: apply writes ${place} for ${agent.name}; this file stays, so ${HOST_NAMES[kind]} would see both until you remove it`,
      );
  }

  agent(full: string, as: Runtime | null, roots: Roots = this.roots) {
    const kind = as ?? agentHost(full);
    if (kind === null || !this.once(full)) return;
    const source = this.read(full, roots);
    if (source === null) return;
    const agent = READERS[kind](source);
    if (typeof agent === "string") {
      this.found.unreadable.push(agent);
      return;
    }
    if (isNotAgent(agent)) {
      this.found.skipped.push(agent.notAgent);
      return;
    }
    this.place(agent, full, kind);
    this.found.agents.push(agent);
    this.host(kind);
  }

  skill(folder: string, roots: Roots = this.roots) {
    if (!this.once(folder)) return;
    const files = walk(folder, roots, this.skip).flatMap((path) => {
      const source = this.read(join(folder, path), roots);
      return source === null ? [] : [{ path, content: source.content }];
    });
    // Only a host's own skills folder is one apply writes, and takes over.
    const shown = isInside(folder, this.input.root) ? this.shown(folder) : null;
    let place =
      shown !== null &&
      Object.values(PROJECT).some((host) => shown.startsWith(`${host.skills}/`))
        ? shown
        : null;
    if (
      place !== null &&
      (this.linked(folder, place) ||
        files.some(({ path }) =>
          this.linked(join(folder, path), `${place}/${path}`),
        ))
    ) {
      this.found.notes.push(
        `${place}: reached through a link. apply never writes through a link, so plan lists its files as conflicts until you remove the link`,
      );
      place = null;
    }
    this.found.skills.push({
      name: folder.split(/[/\\]/).pop()!,
      from: this.shown(folder),
      place,
      real: this.realIn(folder),
      files,
    });
  }

  /** A file's bytes; null, and listed, when it is skipped. */
  private read(full: string, roots: Roots) {
    return skipping(
      () => readSource(full, this.shown(full), roots),
      (skipped) => {
        this.skip(skipped);
        return null;
      },
    );
  }

  /** A skill folder itself, or a folder of skill folders. */
  skillsIn(folder: string, roots: Roots = this.roots) {
    if (this.kind(join(folder, "SKILL.md"), roots) === "file")
      return this.skill(folder, roots);
    for (const file of walk(folder, roots, this.skip))
      if (/^[^/]+\/SKILL\.md$/.test(file))
        this.skill(join(folder, file.split("/")[0]!), roots);
  }

  servers(file: SourceFile, as: Runtime) {
    if (file.full.endsWith(".toml")) {
      const config = codexConfig(file);
      if (typeof config === "string") return this.found.unreadable.push(config);
      this.found.servers.push(...config.servers);
      if (config.other.length > 0)
        this.found.codexConfigOther = { from: file.shown, keys: config.other };
      return;
    }
    const servers = jsonServers(as, file);
    if (typeof servers === "string") this.found.unreadable.push(servers);
    else this.found.servers.push(...servers);
  }

  /** One host's places in the project. */
  project(name: Runtime) {
    const places = PROJECT[name];
    const root = this.input.root;
    const agents = join(root, places.agents);
    if (this.kind(agents) === "folder")
      for (const file of walk(agents, this.roots, this.skip))
        if (isAgentOf(name, file)) this.agent(join(agents, file), name);
    if (this.kind(join(root, places.skills)) === "folder") {
      this.skillsIn(join(root, places.skills));
      this.host(name);
    }
    if (this.kind(join(root, places.mcp)) === "file") {
      this.servers(
        readSource(join(root, places.mcp), places.mcp, this.roots),
        name,
      );
      this.host(name);
    }
    for (const kept of places.kept)
      if (this.kind(join(root, kept)) === "file") {
        this.found.kept.push({
          from: kept,
          why: `${HOST_NAMES[name]} keeps reading it; Nodrail doesn't manage it`,
        });
        this.host(name);
      }
  }

  /** The person's own agents and skills, read only, never their MCP configs. */
  user() {
    const { env, home } = this.input;
    const codexHome = env.CODEX_HOME ?? join(home, ".codex");
    const claudeHome = env.CLAUDE_CONFIG_DIR ?? join(home, ".claude");
    const places: [Runtime, string, string][] = [
      ["claude-code", join(claudeHome, "agents"), join(claudeHome, "skills")],
      ["codex", join(codexHome, "agents"), join(home, ".agents/skills")],
      ["copilot", join(home, ".copilot/agents"), join(home, ".copilot/skills")],
    ];
    for (const [host, agents, skills] of places) {
      if (this.kind(agents) === "folder") {
        const roots = [...this.roots, realRoot(agents)];
        for (const file of walk(agents, roots, this.skip))
          if (isAgentOf(host, file))
            this.agent(join(agents, file), host, roots);
      }
      if (this.kind(skills) === "folder")
        this.skillsIn(skills, [...this.roots, realRoot(skills)]);
    }
  }

  pointedAgents(path: string) {
    const skipped = this.found.skipped.length;
    const pointed = pointedFiles(path, this.input.root, this.roots, this.skip);
    const agents = pointed.files.filter((file) => agentHost(file) !== null);
    // What was skipped there is listed, with why, in place of this.
    if (agents.length === 0 && this.found.skipped.length === skipped)
      throw new CliError(
        `${path}: no agent files there (.md, .agent.md or .toml).`,
      );
    for (const file of agents) this.agent(file, null, pointed.roots);
  }

  pointedSkills(path: string) {
    const pointed = pointedFiles(path, this.input.root, this.roots, this.skip);
    const folders = new Set(
      pointed.files
        .filter((file) => /(^|[/\\])SKILL\.md$/.test(file))
        .map((file) => file.replace(/[/\\]SKILL\.md$/, "")),
    );
    if (folders.size === 0)
      throw new CliError(
        `${path}: no skill there (a folder holding SKILL.md).`,
      );
    for (const folder of folders) this.skill(folder, pointed.roots);
  }

  pointedServers(path: string) {
    const pointed = pointedFiles(path, this.input.root, this.roots, this.skip);
    for (const file of pointed.files)
      this.servers(
        readSource(file, this.shown(file), pointed.roots),
        file.endsWith(".toml") ? "codex" : "claude-code",
      );
  }
}

/**
 * Everything import reads: each host's places in the project, the person's
 * own with --user, and every folder, glob or file it is pointed at.
 */
export function discover(input: ImportSources): Found {
  const discovery = new Discovery(input);
  for (const host of ORDER) discovery.project(host);
  if (input.user) discovery.user();
  for (const path of input.agents) discovery.pointedAgents(path);
  for (const path of input.skills) discovery.pointedSkills(path);
  for (const path of input.mcp) discovery.pointedServers(path);
  const { found } = discovery;
  found.hosts.sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
  return found;
}
