// What a schema issue says to the person who wrote the file: zod's own
// defaults ("Too big: expected number to be <=200", "Invalid key in
// record", "Invalid input") name neither the rule nor the fix, so the
// common ones are put in words that do. A message a schema wrote itself is
// kept as it is.

/** The parts of a zod issue this reads; every zod issue has them. */
export type SchemaIssue = {
  code?: string;
  message: string;
  path: PropertyKey[];
  origin?: string;
  maximum?: number | bigint;
  minimum?: number | bigint;
  inclusive?: boolean;
  values?: unknown[];
  keys?: string[];
  issues?: SchemaIssue[];
  errors?: SchemaIssue[][];
};

const UNITS: Record<string, { unit: [string, string]; fix: [string, string] }> =
  {
    array: { unit: ["item", "items"], fix: ["list fewer", "list more"] },
    set: { unit: ["item", "items"], fix: ["list fewer", "list more"] },
    string: {
      unit: ["character", "characters"],
      fix: ["shorten it", "lengthen it"],
    },
  };

function bound(issue: SchemaIssue, most: boolean) {
  const limit = Number(most ? issue.maximum : issue.minimum);
  const exact = issue.inclusive !== false;
  const words = most
    ? exact
      ? "at most"
      : "under"
    : exact
      ? "at least"
      : "over";
  const kind = UNITS[issue.origin ?? ""];
  const unit = kind ? ` ${kind.unit[limit === 1 ? 0 : 1]}` : "";
  const fix = kind
    ? kind.fix[most ? 0 : 1]
    : most
      ? "make it smaller"
      : "make it larger";
  return `${words} ${limit}${unit}: ${fix}`;
}

/** The branch of a union the value came nearest to matching, if one did. */
function nearest(branches: SchemaIssue[][]) {
  // A branch whose first issue is only "not this type" at the value itself
  // isn't the one the writer meant; one that got further in is.
  const further = branches.filter(
    (branch) =>
      branch.length > 0 &&
      !(
        branch[0]!.path.length === 0 &&
        (branch[0]!.code === "invalid_type" ||
          branch[0]!.code === "invalid_union")
      ),
  );
  return further.length === 1 ? further[0]![0]! : null;
}

/** Each code zod's default message is replaced for: that message, and the
 * words that say the rule and the fix. A schema's own message is kept. */
const TEXTS: Record<
  string,
  { zod: RegExp; text: (issue: SchemaIssue) => string | null }
> = {
  too_big: { zod: /^Too big: /, text: (issue) => bound(issue, true) },
  too_small: { zod: /^Too small: /, text: (issue) => bound(issue, false) },
  invalid_value: {
    zod: /^Invalid (?:option|input): expected /,
    text: (issue) => {
      const values = (issue.values ?? []).map((value) => JSON.stringify(value));
      return values.length === 1
        ? `use ${values[0]}`
        : `use one of ${values.join(", ")}`;
    },
  },
  unrecognized_keys: {
    zod: /^Unrecognized keys?: /,
    text: ({ keys = [] }) =>
      keys.length === 0
        ? null
        : `unknown key${keys.length === 1 ? "" : "s"} ${keys.map((key) => JSON.stringify(key)).join(", ")}: ${unknownKeyFix(keys.length)}`,
  },
  invalid_key: {
    zod: /^Invalid key in record$/,
    text: (issue) => {
      const name = String(issue.path.at(-1) ?? "");
      const why = (issue.issues ?? []).map(issueText).join("; ");
      return `${JSON.stringify(name)} isn't a name this takes${why ? `: ${why}` : ""}; rename it`;
    },
  },
  invalid_union: {
    zod: /^Invalid input$/,
    text: (issue) => {
      const near = nearest(issue.errors ?? []);
      if (!near) return null;
      const inner = near.path.map(String).join(".");
      return `${inner ? `${inner}: ` : ""}${issueText(near)}`;
    },
  },
};

/** An issue's message, naming the rule and the fix where zod's doesn't. */
export function issueText(issue: SchemaIssue): string {
  const words = TEXTS[issue.code ?? ""];
  if (!words?.zod.test(issue.message)) return issue.message;
  return words.text(issue) ?? issue.message;
}

/** A key the schema doesn't know, and what to do about it. */
export const unknownKeyFix = (count: number) =>
  `remove ${count === 1 ? "it" : "them"}, or check the spelling against the docs`;
