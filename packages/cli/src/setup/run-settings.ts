// nodrail.yaml's `runs:`, as apply writes it for the hook: the pattern
// that reads a run's issue key from its branch (see the SDK's issue keys).
import type { ProjectSetup } from "@nodrail/sdk/yaml";
import type { DesiredFile } from "./team-files.ts";

/** Where apply writes nodrail.yaml's `runs:`, for the hook to read issue keys. */
export const RUNS_FILE = ".nodrail/runs.json";

/** The run settings, when nodrail.yaml declares an issue pattern. */
export function runSettings(setup: ProjectSetup): DesiredFile | null {
  if (!setup.issuePattern) return null;
  return {
    path: RUNS_FILE,
    content: Buffer.from(
      `${JSON.stringify({ issue_pattern: setup.issuePattern }, null, 2)}\n`,
    ),
    why: "read each run's issue key from its branch with the project's pattern",
  };
}
