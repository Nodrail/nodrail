type Scalar = string | number | boolean;

const scalar = (value: unknown): value is Scalar =>
  typeof value === "string" ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value));

export function valueAt(attributes: Record<string, unknown>, field: string) {
  let value: unknown = attributes;
  for (const part of field.split(".")) {
    if (typeof value !== "object" || value === null || Array.isArray(value))
      return null;
    if (!Object.hasOwn(value, part)) return null;
    value = (value as Record<string, unknown>)[part];
  }
  return scalar(value) ? value : null;
}

/** Group agent executions by one reportable scalar selected by the caller. */
export function groupExecutionsByField<T extends {
  id: string;
  agentId: string;
  attributes: Record<string, unknown>;
}>(executions: T[], field: string) {
  const groups = new Map<string, { value: Scalar; agents: Set<string>; executions: T[] }>();
  for (const execution of executions) {
    const value = valueAt(execution.attributes, field);
    if (value === null) continue;
    const key = JSON.stringify(value);
    let group = groups.get(key);
    if (!group) {
      group = { value, agents: new Set(), executions: [] };
      groups.set(key, group);
    }
    group.agents.add(execution.agentId);
    group.executions.push(execution);
  }
  return [...groups.values()];
}
