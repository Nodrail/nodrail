// What a run limit's `group_by.brief` names in one declared brief: a
// reported, unclassified scalar it can count by, a field this brief doesn't
// declare, or one it declares but may not group by. Compile and the hook
// read it the same way, so a policy that compiles never meets a field the
// hook can't use.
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

/** How one brief declares the dot-separated field a grouped limit reads. */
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
