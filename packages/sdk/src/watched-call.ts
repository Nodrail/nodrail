// Which call audit mode let go ahead, named as far as a rule would match it
// and no further: a program and its subcommand, a path in the project, an
// agent, a web address's host. Read from the call as the rules see it, with
// its secrets already hidden. Of a command it keeps the first word of each
// one, and a known program's subcommand; nothing after them.
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { ActionDescriptor } from "./protocol.ts";
import { chainedCommands, commandWords } from "./commands.ts";
import { fullPath, relativePath } from "./paths.ts";
import { redact } from "./redact.ts";
import { MAX_WATCHED_CALL } from "./run-watched.ts";

/** A command the rules can't split into plain ones: said, never shown. */
export const UNPARSEABLE = "(unparseable command)";
const OUTSIDE = "(outside the project)";

/** Most commands of a chain, or files of a patch, one name lists. */
const MAX_LISTED = 5;

/**
 * Programs whose first word is a subcommand or a target. After any other
 * program it may be a value, such as a password, so only the program is kept.
 */
const WITH_SUBCOMMANDS = new Set(
  `apt apt-get aws az brew bun bundle cargo composer deno docker
   docker-compose dotnet fly flyctl gcloud gem gh git glab go gradle gradlew
   helm heroku just kubectl make mix mvn mvnw netlify nodrail npm nx pip pip3
   pnpm podman poetry pulumi railway supabase systemctl task terraform tofu
   turbo uv vercel wrangler yarn`.split(/\s+/),
);

/** A program, or its path in the project: no `@` or `:`, as a URL or a login has. */
const PROGRAM = /^[A-Za-z0-9_.~/+-]{1,80}$/;
const SUBCOMMAND = /^[a-z][a-z0-9:_-]{0,39}$/;

/** Whether redaction leaves the word as it is: nothing in it looks secret. */
const plain = (word: string, shape: RegExp) =>
  shape.test(word) && redact(word) === word;

/**
 * A program as it is shown: its name; in the project, its path there, as a
 * rule would match it. Outside, the folders it is in are left out.
 */
function programName(word: string, cwd: string) {
  if (!word.includes("/")) return word;
  const path = fullPath(word, cwd);
  const inside = path && relativePath(projectRoot(cwd) ?? cwd, path);
  if (!inside) return word.split("/").pop() ?? "";
  return isAbsolute(word) || word.startsWith("~")
    ? inside.replaceAll("\\", "/")
    : word;
}

/** A command's program, with its subcommand when it has them; null if neither is safe to name. */
function nameOf([word = "", next = ""]: string[], cwd: string) {
  const program = programName(word, cwd);
  if (!plain(program, PROGRAM)) return null;
  const base = program.split("/").pop() ?? "";
  return WITH_SUBCOMMANDS.has(base) && plain(next, SUBCOMMAND)
    ? `${program} ${next}`
    : program;
}

/** Each name once, in order, and how many are left out. */
function listed(names: string[]) {
  const each = [...new Set(names)];
  const more = each.length - MAX_LISTED;
  return [...each.slice(0, MAX_LISTED), ...(more > 0 ? [`+${more}`] : [])].join(
    "; ",
  );
}

function shellName({ operation, params }: ActionDescriptor, cwd: string) {
  const line = typeof params.command === "string" ? params.command : "";
  const lone = operation === "command.run" ? commandWords(line) : null;
  const names = (lone ? [lone] : chainedCommands(line))?.map((words) =>
    nameOf(words, cwd),
  );
  return names?.length && names.every((name) => name !== null)
    ? listed(names)
    : UNPARSEABLE;
}

/**
 * The project's folder: its repository's, so every folder of it names a file
 * alike. Found by its `.git` (a file in a worktree), without starting git.
 */
function projectRoot(cwd: string) {
  const from = fullPath(cwd, null);
  for (let folder = from; folder; folder = dirname(folder)) {
    if (existsSync(join(folder, ".git"))) return folder;
    if (dirname(folder) === folder) break;
  }
  return from;
}

function fileName({ params }: ActionDescriptor, cwd: string) {
  const paths = Array.isArray(params.paths) ? params.paths : [params.path];
  const root = projectRoot(cwd);
  return listed(
    paths.map((path) => {
      const inside =
        root && typeof path === "string" ? relativePath(root, path) : null;
      if (inside === null) return OUTSIDE;
      return redact(inside.split(/[\\/]+/).join("/")) || ".";
    }),
  );
}

/**
 * Null for a call its tool and operation already name in full: a
 * connection's or another MCP server's, whose resource can be an argument's
 * value, and a web search.
 */
function nameOfCall(action: ActionDescriptor, cwd: string) {
  const { tool, resource } = action;
  if (tool === "shell") return shellName(action, cwd);
  if (tool === "files") return fileName(action, cwd);
  if (tool === "web" && resource.kind === "url" && URL.canParse(resource.id))
    return redact(new URL(resource.id).hostname);
  return tool === "claude-code" &&
    (resource.kind === "agent" || resource.kind === "skill")
    ? `${resource.kind} ${redact(resource.id)}`
    : null;
}

/** The name a watched call is recorded with, for this machine only. */
export function watchedCall(action: ActionDescriptor, cwd: string) {
  const name = nameOfCall(action, cwd);
  if (!name) return null;
  return name.length > MAX_WATCHED_CALL
    ? `${name.slice(0, MAX_WATCHED_CALL - 1)}…`
    : name;
}
