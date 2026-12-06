import {
  keysOf,
  limitPer,
  type PolicyDocument,
  runLimitsOf,
} from "@nodrail/sdk";

/**
 * Limits a control plane counts per value of a key it never sees: one kept
 * on the machine (`share: local`, the default) sends no value, so every run
 * would count as having none.
 */
export function unsharedKeyLimits(
  document: PolicyDocument,
  limits: ReturnType<typeof runLimitsOf>,
) {
  const keys = keysOf(document);
  return limits.flatMap((limit) => {
    const name = limitPer(limit)?.key;
    if (name === undefined || keys[name]?.share === "cloud") return [];
    return [
      `Run limit ${limit.id} counts per key ${name}, which stays on this machine, so the control plane never sees its values. Declare it with share: cloud under keys:, or use mode: warn.`,
    ];
  });
}
