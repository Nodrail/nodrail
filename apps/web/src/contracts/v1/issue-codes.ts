// The codes a stored validation issue may carry. No imports: the receipt
// scrub, which migrations run outside the app, reads this list too.

/**
 * Why a value failed, by code: the engine's value codes, then the receipt
 * reader's capture codes. Anything else is kept as `other`.
 */
export const issueCodes = [
  "required",
  "unknown",
  "type",
  "enum",
  "too-short",
  "too-long",
  "too-few",
  "too-many",
  "below",
  "above",
  "duplicate",
  "parse",
  "not-final",
  "identity",
  "size",
  "contract",
  "other",
] as const;

/** A code as it may be kept: one of the list, else `other`. */
export const safeCode = (code: unknown): IssueCodeText =>
  typeof code === "string" && (issueCodes as readonly string[]).includes(code)
    ? (code as IssueCodeText)
    : "other";

type IssueCodeText = (typeof issueCodes)[number];
