// nodrail.yaml's `runs:`, as apply writes it for the hook: the pattern
// that reads a run's issue key from its branch (see the SDK's issue keys).
import type { ProjectSetup } from "@nodrail/sdk/yaml";
import type { DesiredFile } from "./team-files.ts";

/** Where apply writes nodrail.yaml's `runs:`, for the hook to read issue keys. */
export const RUNS_FILE = ".nodrail/runs.json";

/** Whether nodrail.yaml says anything of runs the hook must be told. */
export const hasRunSettings = (
  setup: Partial<Pick<ProjectSetup, "issuePattern" | "issuesOff">>,
) => Boolean(setup.issuePattern || setup.issuesOff);

/** The run settings, when nodrail.yaml declares a pattern or turns keys off. */
export function runSettings(setup: ProjectSetup): DesiredFile | null {
  if (!hasRunSettings(setup)) return null;
  const settings = setup.issuesOff
    ? { issues: false }
    : { issue_pattern: setup.issuePattern };
  return {
    path: RUNS_FILE,
    content: Buffer.from(`${JSON.stringify(settings, null, 2)}\n`),
    why: setup.issuesOff
      ? "keep runs from carrying an issue key"
      : "read each run's issue key from its branch with the project's pattern",
  };
}
