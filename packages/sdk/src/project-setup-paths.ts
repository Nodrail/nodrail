import type { SetupContext } from "./project-setup.ts";
/**
 * Where the setup's own files may be: inside the project, links followed
 * only within it, and never where nodrail apply writes.
 */
import { joinPath } from "./project-paths.ts";
import { COPILOT_PLACES, SETUP_PLACES } from "./project-team.ts";

export const LEAVES = "The path leaves the project folder";
export const WRITTEN =
  "nodrail apply writes there, so it can't be a source; keep it in a folder of your own";

/**
 * Whether nodrail writes this path for a host. A skill or instructions there
 * would be copied onto itself, then taken for nodrail's own file and one day
 * removed with it.
 */
export const isWrittenPlace = (path: string) =>
  [...SETUP_PLACES, ...COPILOT_PLACES].some(
    (place) => path === place || path.startsWith(`${place}/`),
  ) && !path.startsWith("nodrail.");

/** A path from a resource file, as a project path with links followed. */
export function inProject(context: SetupContext, file: string, ref: string) {
  const path = joinPath(file, ref);
  return path === null ? undefined : context.host.real(path);
}

/** A link loop reads as no such file; anything else stays an error. */
export function realOrLoop(context: SetupContext, file: string, ref: string) {
  try {
    return inProject(context, file, ref);
  } catch (error) {
    if ((error as { code?: string }).code === "ELOOP") return "loop" as const;
    throw error;
  }
}
