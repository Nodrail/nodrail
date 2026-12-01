// The issue a run works on, as a person declares it: `ENG-123`. An issue key
// is an identifier, never content: it is checked strictly, so a title, a
// path or a sentence can't pass for one. Unlike the run key it is not
// hashed: reports and the control plane add cost, verdicts and PR outcomes
// up by it. Pure: the hook, the control plane and browsers share it.

/** Issue keys are at most this long. */
export const MAX_ISSUE_KEY = 64;

/**
 * An issue key: a letter, then letters, digits, `_`, `.` or `-`, ending in a
 * letter or digit, 2 to 64 characters. `ENG-123`, `PROJ_7.2-15`, `gh-42`.
 * Compared exactly, case included.
 */
export const ISSUE_KEY = /^[A-Za-z][A-Za-z0-9_.-]{0,62}[A-Za-z0-9]$/;

/** What a branch name is read with when nodrail.yaml names no pattern. */
export const DEFAULT_ISSUE_PATTERN = "[A-Z][A-Z0-9]+-\\d+";

/** Patterns are at most this long. */
export const MAX_ISSUE_PATTERN = 200;

/** Only the start of a branch this long is read, so no pattern runs long. */
const MAX_BRANCH = 200;

/** Where a run's issue key came from, strongest first. */
export const issueSources = ["env", "brief", "branch"] as const;
export type IssueSource = (typeof issueSources)[number];

/** An issue key and where it came from. */
export type Issue = { issue: string; source: IssueSource };

/** The value as an issue key, or null when it isn't one. */
export const issueKeyOf = (value: unknown): string | null =>
  typeof value === "string" && ISSUE_KEY.test(value) ? value : null;

/** Why a pattern can't read branch names, or null when it can. */
export function issuePatternProblem(pattern: string): string | null {
  if (pattern.length === 0 || pattern.length > MAX_ISSUE_PATTERN)
    return `an issue pattern is 1 to ${MAX_ISSUE_PATTERN} characters`;
  try {
    new RegExp(pattern, "u");
    return null;
  } catch (error) {
    return `the issue pattern isn't a regular expression: ${(error as Error).message}`;
  }
}

/**
 * The issue key a branch name holds: the pattern's first match in it, or its
 * first group when it has one, and only when that is an issue key. Null
 * when it holds none, or the pattern can't be read.
 */
export function issueFromBranch(
  branch: string,
  pattern: string = DEFAULT_ISSUE_PATTERN,
): string | null {
  if (issuePatternProblem(pattern)) return null;
  const match = new RegExp(pattern, "u").exec(branch.slice(0, MAX_BRANCH));
  if (!match) return null;
  return issueKeyOf(match.length > 1 ? match[1] : match[0]);
}
