// What a job may change of the setup (`jobs.<name>.changes`): project
// paths of files the policy hook otherwise keeps from every agent. The
// hook lifts its guard for exactly those files, and only in a session it
// has verified as that job's running attempt (job-hook.ts); the rules
// still decide each call, and their denies still win. Nothing here gives
// a path a meaning: a job lists files, the lock checks each is one of a
// declared Agent's Skill files. Pure: no Node modules.
import { z } from "zod";
import type { ProjectHost } from "./project.ts";
import type { ProjectSetup } from "./project-resources.ts";

/**
 * A project path as written from the project folder: plain names joined
 * by `/`, none starting with a dot, so no `.` or `..`, no hidden or setup
 * folder (`.claude`, `.nodrail`, `.github`), no absolute path, no `\`
 * and no wildcard.
 */
export const CHANGE_PATH =
  /^[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;

/** At most this many files one job may change. */
export const MAX_JOB_CHANGES = 20;

const unique = <T>(items: readonly T[]) => new Set(items).size === items.length;

export const jobChanges = z
  .array(
    z
      .string()
      .max(300)
      .regex(
        CHANGE_PATH,
        "A file's path from the project folder, such as agents/skills/qa/SKILL.md: no ./, .., leading /, dot folder or wildcard",
      ),
  )
  .min(1)
  .max(MAX_JOB_CHANGES)
  .refine(unique, "Lists a file twice");

/** Its real path, or null for a link loop or a path that leaves. */
function realOf(host: Pick<ProjectHost, "real">, path: string) {
  try {
    return host.real(path) ?? null;
  } catch {
    return null;
  }
}

/**
 * What's wrong with a job's `changes`, given the setup: each must be a
 * Markdown file in one of a declared Agent's skills folders, there as
 * written (no link on the way), and none of an Agent's instructions or the
 * host agent file it is read from. Skills only: an Agent's instructions
 * say who the agent is and carry what `apply` writes for its contracts;
 * a Skill is guidance one folder holds, which is what a job needs to
 * propose a change to, in a pull request a person reviews.
 */
export function changeProblems(
  job: { changes?: readonly string[] },
  setup: Pick<ProjectSetup, "agents">,
  host: Pick<ProjectHost, "read" | "real">,
) {
  const problems: string[] = [];
  const folders = setup.agents.flatMap((agent) => agent.skills);
  const definitions = new Set(
    setup.agents.flatMap((agent) => [
      ...(agent.instructions ? [agent.instructions] : []),
      ...(agent.source ? [agent.source.path] : []),
    ]),
  );
  for (const path of job.changes ?? []) {
    const fix = `list only Skill files (a SKILL.md, or another .md in a declared Agent's skills folder)`;
    if (!path.endsWith(".md"))
      problems.push(`changes: ${path} isn't a Markdown file; ${fix}`);
    else if (definitions.has(path))
      problems.push(
        `changes: ${path} is an Agent's instructions, which a job may not change; ${fix}`,
      );
    else if (!folders.some((folder) => path.startsWith(`${folder}/`)))
      problems.push(
        `changes: ${path} isn't in any declared Agent's skills folder; ${fix}`,
      );
    else if (host.read(path) === undefined)
      problems.push(`changes: ${path} isn't a file in the project`);
    else if (realOf(host, path) !== path)
      problems.push(
        `changes: ${path} is reached through a link; name the file where it is`,
      );
  }
  return problems;
}
