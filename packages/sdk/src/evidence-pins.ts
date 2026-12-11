import { isAccountable } from "./document-kinds.ts";
import type { PolicyDocument } from "./policies.ts";
import { localOnly } from "./run-evidence.ts";

/**
 * The evidence bindings and addresses a connected hook will query. Cloud
 * answers only for a revision and the latest result: evidence about a key,
 * and a requirement read by key, age or count, are this machine's alone,
 * so they are never sent (their indexes stay the gate's own).
 */
export function evidencePins(document: PolicyDocument) {
  if (!isAccountable(document)) return undefined;
  const bindings = Object.entries(document.evidence).flatMap(
    ([evidence, contract]) => {
      const subject = contract.subject;
      return subject === "revision" || subject === "none"
        ? [
            {
              evidence,
              contract_digest: contract.contract,
              verifiers: [
                ...new Set(
                  contract.producers.flatMap(({ verifier }) =>
                    verifier ? [verifier] : [],
                  ),
                ),
              ].sort(),
              subject: subject as "revision" | "none",
            },
          ]
        : [];
    },
  );
  const requirements = document.gates.flatMap((gate) =>
    (gate.evidence ?? []).flatMap((need, index) =>
      localOnly(need)
        ? []
        : [
            {
              gate: gate.id,
              index,
              evidence: need.evidence,
              authority: need.authority,
              subject: "revision" as const,
              where: need.where,
            },
          ],
    ),
  );
  return bindings.length || requirements.length
    ? { bindings, requirements }
    : undefined;
}

/**
 * Whether a document reads evidence by history (engine level 10): evidence
 * about a key, or a requirement with a key subject, `max_age` or `count`.
 */
export function readsHistory(document: PolicyDocument) {
  if (!isAccountable(document)) return false;
  return (
    Object.values(document.evidence).some(
      (contract) =>
        contract.subject !== "revision" && contract.subject !== "none",
    ) || document.gates.some((gate) => (gate.evidence ?? []).some(localOnly))
  );
}
