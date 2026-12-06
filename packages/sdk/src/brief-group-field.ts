// What a run limit's `per: brief.<field>`, or a key's `brief:` source, names in
// one declared brief: a reported, unclassified scalar it can read, a field
// this brief doesn't declare, or one it declares but may not use. Compile
// and the hook read it the same way, so a policy that compiles never meets
// a field the hook can't use.
import type { BriefContract } from "./shapes/brief.ts";
import { projectShape } from "./shapes/project.ts";
import type { ResolvedProperty } from "./shapes/types.ts";

export type GroupField = "scalar" | "undeclared" | "unreportable";

function propertyAt(
  properties: Record<string, ResolvedProperty>,
  path: string[],
) {
  let propertiesAt: Record<string, ResolvedProperty> | null = properties;
  let property: ResolvedProperty | undefined;
  for (const part of path) {
    property =
      propertiesAt && Object.hasOwn(propertiesAt, part)
        ? propertiesAt[part]
        : undefined;
    if (!property) return null;
    propertiesAt = property.type === "object" ? property.properties : null;
  }
  return property ?? null;
}

/** How one brief declares the dot-separated field a limit or key reads. */
export function groupFieldIn(
  contract: BriefContract,
  field: string,
): GroupField {
  const path = field.split(".");
  if (!propertyAt(contract.shape.properties, path)) return "undeclared";
  // The reporting projection drops classified and unreported properties.
  const reported = propertyAt(
    projectShape(contract.shape).shape.properties,
    path,
  );
  return reported &&
    reported.type !== "object" &&
    reported.type !== "list" &&
    reported.classification === null
    ? "scalar"
    : "unreportable";
}

/** The value at a path of a validated brief, own properties only. */
export function briefValueAt(value: unknown, path: string[]) {
  let current: unknown = value;
  for (const part of path) {
    if (
      typeof current !== "object" ||
      current === null ||
      Array.isArray(current) ||
      !Object.hasOwn(current, part)
    )
      return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/**
 * Why a brief field can't be read by what names it (`what`, such as
 * `per brief field`), or null: at least one brief must declare it as a
 * reported, unclassified scalar. A brief without it gives no value. With
 * `missing: skip`, a brief that declares the same name otherwise
 * (classified, or not reported) is another agent's own field, and counts as
 * not declaring it; with `deny` it is an error, as its values could never
 * be read.
 */
export function briefFieldProblem(
  field: string,
  briefs: Readonly<Record<string, BriefContract>>,
  { missing, what }: { missing: "deny" | "skip"; what: string },
) {
  const declared = Object.entries(briefs).flatMap(([agent, contract]) => {
    const found = groupFieldIn(contract, field);
    return found === "undeclared" ||
      (found === "unreportable" && missing === "skip")
      ? []
      : [{ agent, found }];
  });
  const unusable = declared.find((each) => each.found === "unreportable");
  if (unusable)
    return `${what} ${field} must be a reported (report: true), unclassified scalar, and ${unusable.agent}'s brief declares it otherwise.`;
  if (!declared.length)
    return `${what} ${field} is declared by no agent's brief; declare it in a contracts brief as a reported, unclassified scalar.`;
  return null;
}
