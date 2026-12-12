import "server-only";
import type { EntityManager } from "typeorm";
import type {
  EvidenceReason,
  EvidenceStatusDto,
} from "@/contracts/v1/evidence";
import {
  matchWhere,
  satisfiesAuthority,
  type CompiledCondition,
  type ProducerClass,
} from "@/contracts/v1/shapes-engine";

/** A gate requirement on evidence, as a published revision pinned it. */
export type EvidenceNeed = {
  evidence: string;
  authority: ProducerClass;
  where: CompiledCondition[];
  /** The binding's contract in that revision. */
  contractDigest: string;
  /** The verifiers that binding names. */
  verifiers: string[];
  /** Runtime reads are limited to verifiers in the project pin. */
  projectScoped?: boolean;
};

type LatestEvidence = {
  id: string;
  producer_class: ProducerClass;
  contract_digest: string;
  validation: "valid" | "invalid" | null;
  authorized_value: Record<string, unknown> | null;
  received_at: Date;
  verifier: string;
  revoked_at: Date | null;
};

/**
 * Whether evidence meets a requirement for one subject, checked
 * in the design's order, first failure first: the subject is known; an
 * event exists for it (the last received decides, by `seq`); its producer
 * class reaches the authority; the revision's binding names its verifier;
 * that verifier isn't revoked (retroactively); it was validated
 * against the pinned contract; it is valid; `where` holds on its value.
 *
 * Only verifier events are read: a reported row, or an installation's,
 * never satisfies a Cloud evaluation.
 */
export async function evidenceShortfall(
  scope: { manager: EntityManager; workspaceId: string },
  environmentIds: string[],
  need: EvidenceNeed,
  subject: string | null,
): Promise<EvidenceStatusDto> {
  const status = (
    reason: EvidenceReason,
    row?: LatestEvidence,
  ): EvidenceStatusDto => ({
    met: reason === "met",
    reason_code: reason,
    event_id: row?.id ?? null,
    verifier: row
      ? {
          name: row.verifier,
          revoked_at: row.revoked_at?.toISOString() ?? null,
        }
      : null,
    received_at: row?.received_at.toISOString() ?? null,
  });
  if (!subject) return status("subject_unknown");
  const [row]: LatestEvidence[] = await scope.manager.query(
    `SELECT e.id, e.producer_class, e.contract_digest, e.validation,
            e.authorized_value, e.received_at, v.name AS verifier, v.revoked_at
     FROM nodrail.contract_events e
     JOIN nodrail.evidence_verifiers v
       ON v.workspace_id = e.workspace_id AND v.id = e.verifier_id
     WHERE e.workspace_id = $1 AND e.environment_id = ANY($2::uuid[])
       AND e.evidence = $3 AND e.subject_revision = $4
       AND e.authority = 'authoritative'
       AND ($5::text[] IS NULL OR (v.name = ANY($5) AND e.contract_digest = $6))
     ORDER BY e.seq DESC
     LIMIT 1`,
    [
      scope.workspaceId,
      environmentIds,
      need.evidence,
      subject,
      need.projectScoped ? need.verifiers : null,
      need.contractDigest,
    ],
  );
  if (!row) return status("no_event");
  if (!satisfiesAuthority(row.producer_class, need.authority))
    return status("authority", row);
  if (!need.verifiers.includes(row.verifier))
    return status("producer_not_allowed", row);
  if (row.revoked_at) return status("verifier_revoked", row);
  if (row.contract_digest !== need.contractDigest)
    return status("contract_mismatch", row);
  if (row.validation !== "valid") return status("invalid", row);
  if (!matchWhere(need.where, row.authorized_value ?? {}))
    return status("where_unmet", row);
  return status("met", row);
}
