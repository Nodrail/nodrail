// What of a value may leave the machine: each declared property that is
// shared (`share: cloud`, from the property, its object or its shape; free
// text is local and any other value shared when nothing says otherwise)
// and not classified. Shared text (a string, or a list of strings) is
// redacted with the redactor decisions use and capped: SHARED_TEXT.field
// characters a field, SHARED_TEXT.value bytes a value. Undeclared,
// classified and local values never leave. Hooks apply this before
// sending, and the control plane applies it again before keeping anything,
// so a client that sends more still has it dropped. Plain TypeScript:
// browsers bundle this.
import { redact } from "../redact.ts";
import { characters } from "./limits.ts";
import type { ResolvedProperty, ResolvedShape } from "./types.ts";
import { scalarValid, type ValueIssue } from "./validate.ts";

export type Share = "local" | "cloud";

export const SHARED_TEXT = {
  /** Characters (code points) of one shared string. */
  field: 500,
  /** Bytes (UTF-8) of all shared text in one value. */
  value: 2048,
} as const;

const ELLIPSIS = "…";

/** Whether a property holds free text: a string, or a list of strings. */
export const isText = (property: ResolvedProperty) =>
  property.type === "string" ||
  (property.type === "list" && property.of.type === "string");

/**
 * Whether a property's value leaves the machine when nothing says: free
 * text stays (`local`), any other value goes (`cloud`), as before `share`
 * existed, so no digest changes. A resolved property keeps `share` only
 * where it differs from this.
 */
export const defaultShare = (property: ResolvedProperty) =>
  isText(property) ? ("local" as const) : ("cloud" as const);

/**
 * The `share` a property takes: its own, else `inherited`; none for a
 * classified value, which takes no default and hands none to what it
 * holds. False after reporting a classified value said to be shared.
 */
export function shareOf(
  decl: { share?: Share; classification?: string },
  at: (string | number)[],
  report: (code: string, path: (string | number)[], message: string) => void,
  inherited: Share | undefined,
): Share | undefined | false {
  if (!decl.classification) return decl.share ?? inherited;
  if (decl.share !== "cloud") return undefined;
  report(
    "share-classified",
    [...at, "share"],
    "A secret or pii value never leaves the machine; drop share: cloud",
  );
  return false;
}

/** Whether a property's value may leave the machine, as declared. */
export const isShared = (property: ResolvedProperty) =>
  property.classification === null &&
  (property.share ?? defaultShare(property)) === "cloud";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const bytes = (text: string) => new TextEncoder().encode(text).length;

/** At most `max` code points, the last one an ellipsis when cut. */
function cutCharacters(text: string, max: number) {
  if (characters(text) <= max) return text;
  let kept = "";
  let count = 0;
  for (const char of text) {
    if (count === max - 1) break;
    kept += char;
    count += 1;
  }
  return kept + ELLIPSIS;
}

/** At most `max` bytes, the last character an ellipsis when cut; empty when nothing fits. */
function cutBytes(text: string, max: number) {
  if (bytes(text) <= max) return text;
  const room = max - bytes(ELLIPSIS);
  let kept = "";
  let used = 0;
  for (const char of text) {
    const size = bytes(char);
    if (used + size > room) break;
    kept += char;
    used += size;
  }
  return kept ? kept + ELLIPSIS : "";
}

/** What a value may still spend on text, and whether it may carry any. */
type Budget = { left: number; text: boolean };

/** A whole value's budget for shared text, as `cloudValue` starts it. */
export const textBudget = (): Budget => ({
  left: SHARED_TEXT.value,
  text: true,
});

/**
 * One shared string: redacted, then capped. An empty one costs nothing;
 * undefined once the value's budget is spent.
 */
function sharedString(value: string, budget: Budget) {
  const clean = cutCharacters(redact(value), SHARED_TEXT.field);
  if (!clean) return clean;
  const text = cutBytes(clean, budget.left);
  if (!text) {
    budget.left = 0;
    return undefined;
  }
  budget.left -= bytes(text);
  return text;
}

/**
 * Shared text of the kind its property declares, and nothing else: a string
 * for a string, a list of strings for a list. Anything else is dropped.
 * Text is redacted and capped, spending `budget`; whoever keeps text a
 * contract shares (the control plane's scrub of older rows too) cuts it
 * here.
 */
export function sharedText(
  property: Pick<ResolvedProperty, "type">,
  value: unknown,
  budget: Budget,
) {
  if (!budget.text || budget.left <= 0) return undefined;
  if (property.type === "string")
    return typeof value === "string" ? sharedString(value, budget) : undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string"))
    return undefined;
  const kept: string[] = [];
  for (const item of value as string[]) {
    const text = sharedString(item, budget);
    if (text === undefined) break;
    kept.push(text);
  }
  return kept;
}

function keptValue(
  property: ResolvedProperty,
  value: unknown,
  budget: Budget,
): unknown {
  if (isText(property)) return sharedText(property, value, budget);
  if (property.type === "object")
    return isRecord(value)
      ? keptObject(property.properties, value, budget)
      : undefined;
  if (property.type === "list")
    return Array.isArray(value)
      ? value.map((item) => keptValue(property.of, item, budget))
      : undefined;
  // Never a value the property doesn't take: a string where an integer
  // is declared, say, which an older contract of the same name allowed.
  return scalarValid(property, value) ? value : undefined;
}

function keptObject(
  properties: Record<string, ResolvedProperty>,
  value: Record<string, unknown>,
  budget: Budget,
) {
  const kept: Record<string, unknown> = {};
  for (const [name, found] of Object.entries(value)) {
    const property = Object.hasOwn(properties, name)
      ? properties[name]
      : undefined;
    if (!property || !isShared(property)) continue;
    const item = keptValue(property, found, budget);
    if (item !== undefined) kept[name] = item;
  }
  return kept;
}

/**
 * The part of a value that may leave the machine: only what `isShared`
 * allows, text redacted and capped, in the order the value holds it. The
 * same input always gives the same output, and applying it twice changes
 * nothing more. `text: false` leaves out all text, shared or not: what a
 * telemetry span carries, since its endpoint may not be Nodrail's.
 */
export function cloudValue(
  shape: ResolvedShape,
  value: Record<string, unknown>,
  { text = true }: { text?: boolean } = {},
): Record<string, unknown> {
  return keptObject(shape.properties, value, {
    left: SHARED_TEXT.value,
    text,
  });
}

/**
 * The declared property a validation path ends at, walking list indices
 * into their items; null when the path isn't declared.
 */
function propertyAt(
  properties: Record<string, ResolvedProperty>,
  path: string,
): { property: ResolvedProperty; withheld: boolean; text: boolean } | null {
  let here: Record<string, ResolvedProperty> | null = properties;
  let property: ResolvedProperty | null = null;
  let withheld = false;
  let text = false;
  const parts = path.split(".");
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    if (property?.type === "list" && /^\d+$/.test(part)) {
      property = property.of;
    } else {
      if (!here || !Object.hasOwn(here, part)) return null;
      property = here[part]!;
    }
    text ||= isText(property);
    withheld ||= !isShared(property) || text;
    here = property.type === "object" ? property.properties : null;
  }
  return property ? { property, withheld, text } : null;
}

/** Whether a validation path is declared by the shape: its names never come from the value. */
export const isDeclaredPath = (shape: ResolvedShape, path: string) =>
  propertyAt(shape.properties, path) !== null;

/** The value at a validation path, list indices included. */
function valueOn(value: unknown, path: string): unknown {
  let here = value;
  for (const part of path.split(".")) {
    if (Array.isArray(here) && /^\d+$/.test(part)) here = here[Number(part)];
    else if (isRecord(here) && Object.hasOwn(here, part)) here = here[part];
    else return undefined;
  }
  return here;
}

/**
 * Whether an issue can come from what `cloudValue` did, rather than from
 * the value: a classified or local value left out (`required`); shared
 * text redacted or cut (`too-long` while within the field's cap,
 * `too-short`); a shared list cut at the value's budget (`too-few`).
 * A value of the wrong type, or anything off text, always counts.
 */
function fromWithholding(
  shape: ResolvedShape,
  value: unknown,
  issue: Pick<ValueIssue, "path" | "code">,
) {
  const at = propertyAt(shape.properties, issue.path);
  if (!at?.withheld) return false;
  if (issue.code === "required") return true;
  if (!at.text) return false;
  if (issue.code === "too-short" || issue.code === "too-few") return true;
  if (issue.code !== "too-long") return false;
  const found = valueOn(value, issue.path);
  return typeof found === "string" && characters(found) <= SHARED_TEXT.field;
}

/**
 * The issues of `value` that still count once local and classified values
 * may have been held back, and shared text redacted or shortened, on the way.
 */
export function beyondWithheld<Issue extends Pick<ValueIssue, "path" | "code">>(
  shape: ResolvedShape,
  issues: Issue[],
  value: unknown,
): Issue[] {
  return issues.filter((issue) => !fromWithholding(shape, value, issue));
}
