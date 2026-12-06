// What a declared check's run offers the team's evidence contract, shared by
// the MCP check tool and by `plan`, which reads the same contracts. The
// runner observes; it never says whether a run passed. The contract decides
// what is valid evidence, and a gate's `where` decides what counts.
import type { EvidenceContract } from "@nodrail/sdk";
import { checkValue, PAYLOAD_BYTES } from "@nodrail/sdk/contracts";
import type { CHECK_ISOLATIONS } from "@nodrail/sdk/ledger";
import { CHECK_OBSERVATION, type declaredChecks } from "@nodrail/sdk/yaml";
import type { z } from "zod";

export type CheckConfig = z.infer<typeof declaredChecks>[string];

/** What the check runner observed of one run. */
export type CheckObservation = {
  exit_code: number;
  started_at: string;
  finished_at: string;
  isolation: (typeof CHECK_ISOLATIONS)[number];
};

/** The isolation a check runs in: a clean copy, after its setup if it declares one. */
export const isolationOf = (
  check: CheckConfig,
): CheckObservation["isolation"] =>
  check.setup ? "worktree-setup" : "worktree";

/**
 * The value a run offers the contract: each observed field the contract's
 * shape declares, and each field the check's `record` derives from the
 * observation. Nothing else, and no status of Nodrail's own.
 */
export function checkResult(
  contract: EvidenceContract,
  check: CheckConfig,
  observation: CheckObservation,
): Record<string, unknown> {
  const value: Record<string, unknown> = {};
  for (const field of CHECK_OBSERVATION)
    if (Object.hasOwn(contract.shape.properties, field))
      value[field] = observation[field];
  for (const [field, { from, map }] of Object.entries(check.record ?? {})) {
    const seen = String(observation[from]);
    const key = Object.hasOwn(map, seen) ? seen : "*";
    if (Object.hasOwn(map, key)) value[field] = map[key];
  }
  return value;
}

/** A run of the check that exited with this code, as `plan` imagines it. */
const imagined = (check: CheckConfig, code: number): CheckObservation => ({
  exit_code: code,
  started_at: "2000-01-01T00:00:00.000Z",
  finished_at: "2000-01-01T00:00:01.000Z",
  isolation: isolationOf(check),
});

/** The contract's verdict on a run that exited with this code. */
export function judgeRun(
  contract: EvidenceContract,
  check: CheckConfig,
  code: number,
) {
  return checkValue(
    contract.shape,
    checkResult(contract, check, imagined(check, code)),
    PAYLOAD_BYTES.evidence,
  );
}

/** Whether a run that exited non-zero is valid evidence under the contract. */
export const acceptsNonZero = (
  contract: EvidenceContract,
  check: CheckConfig,
) => judgeRun(contract, check, 1).state === "valid";
