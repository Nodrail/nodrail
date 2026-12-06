// What engine level 7 adds to a document: a gate requirement decided by
// `where` alone, and a receipt with no verdict role. A document that uses
// neither asks for the level it always did.
import type { Compiling } from "./compile-runs.ts";
import type { PolicyDocument } from "./policies.ts";
import { pick } from "./positions.ts";
import { GENERAL_ENGINE_LEVEL } from "./shapes/limits.ts";
import type { ReceiptContract } from "./shapes/receipt.ts";
import { roleProperty } from "./shapes/validate.ts";

/** Whether any of these receipts has no verdict role. */
export const withoutVerdictRole = (receipts: Iterable<ReceiptContract>) =>
  [...receipts].some((receipt) => !roleProperty(receipt.shape, "verdict"));

/** Whether a compiled document uses what engine level 7 adds. */
export function usesGeneralForm(document: PolicyDocument) {
  if (document.version < 3 || !("receipts" in document)) return false;
  return (
    withoutVerdictRole(Object.values(document.receipts)) ||
    document.gates.some((gate) =>
      gate.requires.some((need) => need.verdicts.length === 0),
    )
  );
}

/** A receipt with no verdict role is engine level 7 in the contracts' file. */
export function verdictRoleLevels(
  compiling: Compiling,
  receipts: Record<string, ReceiptContract>,
  level: number,
) {
  const contracts = compiling.state.contracts!;
  if (level >= GENERAL_ENGINE_LEVEL) return;
  const named = new Map(Object.values(receipts).map((r) => [r.name, r]));
  for (const receipt of named.values())
    if (!roleProperty(receipt.shape, "verdict"))
      compiling.collector.error(
        pick(contracts, [
          ["contracts", "receipts", receipt.name],
          ["contracts", "receipts"],
        ]),
        `receipt ${receipt.name} has no verdict role; it needs required_engine_version: ${GENERAL_ENGINE_LEVEL} in this file, so older engines refuse it.`,
      );
}

export { GENERAL_ENGINE_LEVEL };
