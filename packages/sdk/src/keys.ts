// Keys: values a team declares to group and limit its work by, such as the
// issue a run works on. Nothing is built in: a key has the name the team
// gives it, is read from the sources it lists, in order, and must match its
// pattern. The first source that yields a matching value wins. A value is
// an identifier, never content: it is checked strictly and never cut, so a
// title, a path or a sentence can't pass for one, and it is never used to
// name a file. Pure: the hook, the control plane and browsers share it.
//
// keys:
//   issue:
//     from: [env:NODRAIL_ISSUE, brief:issue, "branch:([A-Z][A-Z0-9]+-\\d+)"]
//     share: cloud
import { keyRegexShape } from "./key-regex.ts";
import { z } from "zod";

/** A key's name: lowercase, as it is written in `key.<name>`. */
export const KEY_NAME = /^[a-z][a-z0-9_]{0,31}$/;

/** A key's value is at most this long. */
export const MAX_KEY_VALUE = 128;

/**
 * A key's value: a letter or digit, then letters, digits and `_ . : # @ + -`,
 * at most 128 characters. No `/`, `\`, space or anything else, so a value is
 * never a path, a sentence or markup. Compared exactly, case included.
 */
export const KEY_VALUE = /^[A-Za-z0-9][A-Za-z0-9_.:#@+-]{0,127}$/;

/** Keys one project declares at most. */
export const MAX_KEYS = 16;
/** Sources one key lists at most. */
export const MAX_KEY_SOURCES = 8;
/** A pattern or branch expression is at most this long. */
export const MAX_KEY_REGEX = 200;
/** Only the start of a branch this long is read, so no expression runs long. */
export const MAX_BRANCH = 200;

/** Where a key's value can come from. */
export const keySourceKinds = ["env", "brief", "branch"] as const;
export type KeySourceKind = (typeof keySourceKinds)[number];

/** One declared source, read. */
export type KeySource =
  | { kind: "env"; name: string }
  | { kind: "brief"; field: string }
  | { kind: "branch"; regex: string };

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const BRIEF_FIELD =
  /^[A-Za-z_][A-Za-z0-9_-]{0,63}(?:\.[A-Za-z_][A-Za-z0-9_-]{0,63}){0,7}$/;

/**
 * Why an expression can't be a key's pattern or branch expression, or null.
 * `groups` is the number of capture groups it must have, when it must.
 */
export function keyRegexProblem(
  source: string,
  { groups, what }: { groups?: number; what: string },
): string | null {
  if (source.length === 0 || source.length > MAX_KEY_REGEX)
    return `${what} is 1 to ${MAX_KEY_REGEX} characters`;
  let regex: RegExp;
  try {
    regex = new RegExp(source, "u");
  } catch (error) {
    return `${what} isn't a regular expression: ${(error as Error).message}`;
  }
  const shape = keyRegexShape(regex.source);
  if (!shape.ok) return `${what} has ${shape.problem}`;
  if (groups !== undefined && shape.groups !== groups)
    return `${what} needs exactly ${groups} capture group${groups === 1 ? "" : "s"}, the part that is the value, such as ([A-Z]+-\\d+)`;
  return null;
}

/** A declared source, read, or why it can't be. */
export function keySourceOf(text: string): KeySource | { problem: string } {
  const colon = text.indexOf(":");
  const kind = colon < 0 ? text : text.slice(0, colon);
  const rest = colon < 0 ? "" : text.slice(colon + 1);
  switch (kind) {
    case "env":
      return ENV_NAME.test(rest)
        ? { kind, name: rest }
        : { problem: `env:${rest} names no environment variable` };
    case "brief":
      return BRIEF_FIELD.test(rest)
        ? { kind, field: rest }
        : { problem: `brief:${rest} names no brief field` };
    case "branch": {
      const problem = keyRegexProblem(rest, {
        groups: 1,
        what: "a branch: expression",
      });
      return problem ? { problem } : { kind, regex: rest };
    }
    default:
      return {
        problem: `${text} isn't a key source: use env:<VARIABLE>, brief:<field> or branch:<expression with one capture group>`,
      };
  }
}

/** One key, as a team declares it. */
export const keyDeclaration = z.strictObject({
  /** Where the value comes from, tried in order: the first that yields one wins. */
  from: z
    .array(
      z
        .string()
        .min(1)
        .max(MAX_KEY_REGEX + 10),
    )
    .min(1)
    .max(MAX_KEY_SOURCES)
    .superRefine((sources, context) => {
      sources.forEach((text, index) => {
        const read = keySourceOf(text);
        if ("problem" in read)
          context.addIssue({
            code: "custom",
            path: [index],
            message: read.problem,
          });
      });
    }),
  /** What a value must match, whole, wherever it came from. */
  pattern: z
    .string()
    .superRefine((pattern, context) => {
      const problem = keyRegexProblem(pattern, { what: "the pattern" });
      if (problem) context.addIssue({ code: "custom", message: problem });
    })
    .optional(),
  /** `cloud` lets the value leave the machine; `local`, the default, keeps it here. */
  share: z.enum(["local", "cloud"]).optional(),
});
export type KeyDeclaration = z.infer<typeof keyDeclaration>;

/** Every key a project declares, by name. */
export const keysField = z
  .record(
    z
      .string()
      .regex(
        KEY_NAME,
        "A key's name is a lowercase letter, then lowercase letters, digits and _, at most 32 characters",
      ),
    keyDeclaration,
  )
  .refine(
    (keys) => Object.keys(keys).length <= MAX_KEYS,
    `Declare at most ${MAX_KEYS} keys`,
  );
export type KeyDeclarations = z.infer<typeof keysField>;

/** The value, when it is one a key can have; null otherwise, never cut. */
export const keyValueOf = (value: unknown): string | null =>
  typeof value === "string" && KEY_VALUE.test(value) ? value : null;

/** A key's name, when it is one. */
export const keyNameOf = (value: unknown): string | null =>
  typeof value === "string" && KEY_NAME.test(value) ? value : null;

/** Key values by name, as they travel and are kept. */
export const keyValues = z
  .record(z.string().regex(KEY_NAME), z.string().regex(KEY_VALUE))
  .refine((keys) => Object.keys(keys).length <= MAX_KEYS, "Too many keys");
export type KeyValues = Record<string, string>;

/** `key.<name>`, how filters, groupings and limits name a key. */
export const KEY_REFERENCE = /^key\.([a-z][a-z0-9_]{0,31})$/;

/** The key a `key.<name>` reference names, or null. */
export const keyReferenced = (reference: unknown): string | null =>
  typeof reference === "string"
    ? (KEY_REFERENCE.exec(reference)?.[1] ?? null)
    : null;

/** What a key can be read from, each read only when its source is reached. */
export type KeyInputs = {
  env?: Record<string, string | undefined>;
  /** A brief field's value, when a dispatch's validated brief declares it. */
  brief?: (field: string) => unknown;
  /** The current branch, or null when there is none. */
  branch?: () => string | null;
};

/** A value and the declared source it came from, as written. */
export type ExtractedKey = { value: string; source: string };

const compiled = new Map<string, RegExp>();
/** The expression compiled once, by its source. */
function regexOf(source: string) {
  let regex = compiled.get(source);
  if (!regex) {
    regex = new RegExp(source, "u");
    compiled.set(source, regex);
  }
  return regex;
}

/** Whether a value matches the key's pattern, whole; any value without one. */
export function matchesPattern(value: string, pattern: string | undefined) {
  if (pattern === undefined) return true;
  if (keyRegexProblem(pattern, { what: "the pattern" })) return false;
  return regexOf(`^(?:${pattern})$`).test(value);
}

/** What one source yields, unchecked. */
function rawValue(source: KeySource, inputs: KeyInputs): unknown {
  switch (source.kind) {
    case "env":
      return inputs.env?.[source.name]?.trim();
    case "brief":
      return inputs.brief?.(source.field);
    case "branch": {
      const branch = inputs.branch?.();
      if (!branch) return null;
      return regexOf(source.regex).exec(branch.slice(0, MAX_BRANCH))?.[1];
    }
  }
}

/**
 * A key's value: the first declared source, in order, that yields a valid
 * value matching the pattern. `only` limits the sources tried to some
 * kinds, such as those a call can read before its brief is known. Null
 * when none yields one.
 */
export function extractKey(
  declaration: KeyDeclaration,
  inputs: KeyInputs,
  { only }: { only?: readonly KeySourceKind[] } = {},
): ExtractedKey | null {
  for (const text of declaration.from) {
    const source = keySourceOf(text);
    if ("problem" in source) continue;
    if (only && !only.includes(source.kind)) continue;
    const value = keyValueOf(rawValue(source, inputs));
    if (value && matchesPattern(value, declaration.pattern))
      return { value, source: text };
  }
  return null;
}

/** Where a source stands among the key's: lower is stronger; unknown is last. */
export const sourceRank = (declaration: KeyDeclaration, source: string) => {
  const at = declaration.from.indexOf(source);
  return at < 0 ? declaration.from.length : at;
};

/** The kind of a declared source, as written. */
export const sourceKind = (source: string): KeySourceKind | null => {
  const read = keySourceOf(source);
  return "problem" in read ? null : read.kind;
};

/** Only the values whose key may leave the machine (`share: cloud`). */
export function sharedKeys(
  values: Readonly<KeyValues>,
  declarations: Readonly<KeyDeclarations> | undefined,
): KeyValues {
  const shared: KeyValues = {};
  for (const [name, value] of Object.entries(values))
    if (declarations?.[name]?.share === "cloud" && keyValueOf(value))
      shared[name] = value;
  return shared;
}

/** The values, or undefined when there are none, as payloads leave them out. */
export const someKeys = (values: Readonly<KeyValues> | null | undefined) =>
  values && Object.keys(values).length ? { ...values } : undefined;

/**
 * Key values read from a wire, each name and value checked; anything that
 * isn't one is left out, never cut or fixed.
 */
export function keyValuesOf(value: unknown): KeyValues {
  const found: KeyValues = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return found;
  for (const [name, each] of Object.entries(value)) {
    if (Object.keys(found).length >= MAX_KEYS) break;
    const key = keyNameOf(name);
    const checked = keyValueOf(each);
    if (key && checked) found[key] = checked;
  }
  return found;
}

/**
 * Each key's value from a branch name alone, with its declared `branch:`
 * sources only: what a merged PR's head branch says. Only keys whose
 * values may leave the machine, unless `all`.
 */
export function keysFromBranch(
  declarations: Readonly<KeyDeclarations> | undefined,
  branch: string,
  { all = false }: { all?: boolean } = {},
): KeyValues {
  const found: KeyValues = {};
  for (const [name, declaration] of Object.entries(declarations ?? {})) {
    if (!all && declaration.share !== "cloud") continue;
    const key = extractKey(
      declaration,
      { branch: () => branch },
      {
        only: ["branch"],
      },
    );
    if (key) found[name] = key.value;
  }
  return found;
}

/** The span attribute that carries a key's value: `nodrail.key.<name>`. */
export const KEY_ATTRIBUTE_PREFIX = "nodrail.key.";

/**
 * Span attributes for values already allowed to leave the machine, each
 * name and value checked again.
 */
export function keyAttributes(
  values: Readonly<KeyValues> | null | undefined,
): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const [name, value] of Object.entries(keyValuesOf(values)))
    attributes[`${KEY_ATTRIBUTE_PREFIX}${name}`] = value;
  return attributes;
}

/** Key values from span attributes, each checked; none that aren't. */
export function keysFromAttributes(
  attributes: Readonly<Record<string, unknown>>,
): KeyValues {
  const found: Record<string, unknown> = {};
  for (const [attribute, value] of Object.entries(attributes))
    if (attribute.startsWith(KEY_ATTRIBUTE_PREFIX))
      found[attribute.slice(KEY_ATTRIBUTE_PREFIX.length)] = value;
  return keyValuesOf(found);
}

/**
 * The run's keys that may leave the machine (`share: cloud`), which the
 * control plane adds the run's cost, verdicts and outcomes up by.
 */
export function withKeys<T extends { key: string }>(
  run: T,
  keys?: Readonly<KeyValues> | null,
) {
  const shared = someKeys(keyValuesOf(keys));
  return shared ? { ...run, keys: shared } : run;
}
