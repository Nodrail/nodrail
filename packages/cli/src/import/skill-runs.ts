// What a skill does besides instruct: Claude Code runs the hooks in its
// frontmatter and the commands written in its text by itself, not as tool
// calls, so no PreToolUse hook sees them; `allowed-tools` lets the tools it
// names run without asking the person.
import { parse } from "yaml";
import type { FoundSkill } from "./found.ts";

const FRONTMATTER =
  /^﻿?\s*---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;
/** `` !`command` `` anywhere in the text, code samples too: better one too many. */
const INLINE = /!`([^`]+)`/g;
/** A fenced block opened with ```` ```! ````. */
const BLOCK =
  /^[ \t]*(?:`{3,}|~{3,})![^\n]*\n([\s\S]*?)(?:^[ \t]*(?:`{3,}|~{3,})|$(?![\s\S]))/gm;

const shown = (values: string[], most = 3) => {
  const short = values.map((value) => {
    const line = value.trim().replace(/\s+/g, " ");
    return line.length > 60 ? `${line.slice(0, 60)}…` : line;
  });
  return short.length > most
    ? `${short.slice(0, most).join(", ")} and ${short.length - most} more`
    : short.join(", ");
};

/** The frontmatter's fields, or null when they can't be read as Claude Code may. */
function frontmatter(text: string): Record<string, unknown> | null {
  const found = FRONTMATTER.exec(text);
  if (!found) return /^﻿?\s*---/.test(text) ? null : {};
  try {
    const value: unknown = parse(found[1] ?? "", { merge: true });
    if (value === null || value === undefined) return {};
    return typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** A field by name, whatever its case and separators. */
const fieldOf = (fields: Record<string, unknown>, name: string) =>
  Object.entries(fields).find(
    ([key]) => key.toLowerCase().replace(/[-_\s]/g, "") === name,
  )?.[1];

/** What a skill runs or allows by itself, each said; none for most skills. */
export function skillRuns(skill: Pick<FoundSkill, "files">): string[] {
  const file = skill.files.find(({ path }) => path === "SKILL.md");
  if (!file) return [];
  const text = file.content.toString("utf8");
  const fields = frontmatter(text);
  const runs: string[] = [];
  if (fields === null) runs.push("frontmatter nodrail can't read");
  const hooks = fieldOf(fields ?? {}, "hooks");
  if (hooks !== undefined && hooks !== null)
    runs.push(
      typeof hooks === "object"
        ? `its own hooks (${shown(Object.keys(hooks))})`
        : "its own hooks",
    );
  const tools = fieldOf(fields ?? {}, "allowedtools");
  const allowed = (Array.isArray(tools) ? tools : [tools]).filter(
    (tool) => tool !== undefined && tool !== null && tool !== "",
  );
  if (allowed.length > 0)
    runs.push(
      `allowed-tools (${shown(allowed.map((tool) => (typeof tool === "string" ? tool : JSON.stringify(tool))))})`,
    );
  const commands = [...text.matchAll(INLINE), ...text.matchAll(BLOCK)].map(
    ([, command]) => command!,
  );
  if (commands.length > 0)
    runs.push(`commands run when it loads (${shown(commands)})`);
  return runs;
}
