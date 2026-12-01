import { readFileSync } from "node:fs";
import { hookCallsFile, type ConnectionCalls } from "./connections.ts";
import { issuePatternProblem } from "./issue-key.ts";

/**
 * The run settings `nodrail apply` writes from nodrail.yaml's `runs:`, as
 * the hook reads them: `{ "issue_pattern": "<regular expression>" }`.
 */
export function readRunSettings(file: string): { issuePattern: string | null } {
  const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
  const pattern =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>).issue_pattern
      : undefined;
  const keys = raw && typeof raw === "object" ? Object.keys(raw) : [];
  if (
    keys.some((key) => key !== "issue_pattern") ||
    (pattern !== undefined &&
      (typeof pattern !== "string" || issuePatternProblem(pattern)))
  )
    throw new Error(`${file} isn't a run settings file`);
  return { issuePattern: pattern ?? null };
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
