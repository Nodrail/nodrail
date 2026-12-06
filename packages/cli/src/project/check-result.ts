// What a declared check's run is recorded as, shared by the MCP check tool
// and by `plan`, which reads the same contracts.
import type { EvidenceContract } from "@nodrail/sdk";
import { checkValue, PAYLOAD_BYTES } from "@nodrail/sdk/contracts";

/**
 * A check's result: its status, and its exit code where the contract
 * declares one. Nodrail gives it no further meaning: the team's evidence
 * contract decides whether a result is valid evidence.
 */
export function checkResult(
  contract: EvidenceContract,
  code: number,
): Record<string, unknown> {
  const status = code === 0 ? "passed" : "failed";
  return Object.hasOwn(contract.shape.properties, "exit_code")
    ? { status, exit_code: code }
    : { status };
}

/** Whether a failed run of the check is valid evidence under its contract. */
export const acceptsFailure = (contract: EvidenceContract) =>
  checkValue(contract.shape, checkResult(contract, 1), PAYLOAD_BYTES.evidence)
    .state === "valid";
