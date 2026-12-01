import { readFileSync } from "node:fs";
import { hookCallsFile, type ConnectionCalls } from "./connections.ts";
import { issuePatternProblem } from "./issue-key.ts";

const RUN_SETTINGS = new Set(["issue_pattern", "issues"]);

/**
 * The run settings `nodrail apply` writes from nodrail.yaml's `runs:`, as
 * the hook reads them: `{ "issue_pattern": "<regular expression>" }`, or
 * `{ "issues": false }`, which turns issue keys off.
 */
export function readRunSettings(file: string) {
  const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
  const fields =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;
  const pattern = fields?.issue_pattern;
  if (
    !fields ||
    Object.keys(fields).some((key) => !RUN_SETTINGS.has(key)) ||
    (fields.issues !== undefined && fields.issues !== false) ||
    (pattern !== undefined &&
      (typeof pattern !== "string" || issuePatternProblem(pattern)))
  )
    throw new Error(`${file} isn't a run settings file`);
  return {
    issuePattern: (pattern as string | undefined) ?? null,
    issuesOff: fields.issues === false,
  };
}

/** The connections file `nodrail apply` writes, as the hook reads it. */
export function readConnections(file: string): ConnectionCalls {
  const parsed = hookCallsFile.safeParse(
    JSON.parse(readFileSync(file, "utf8")),
  );
  if (!parsed.success) throw new Error(`${file} isn't a connections file`);
  // Server names are unique among both, as nodrail.yaml is checked.
  return { ...parsed.data.connections, ...parsed.data.plugins };
}
