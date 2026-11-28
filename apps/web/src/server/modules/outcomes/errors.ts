import "server-only";
import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import {
  outcomeRejections,
  type OutcomeRejection,
} from "@/contracts/v1/outcomes";
import { EvidenceError } from "@/server/modules/evidence/errors";

/**
 * A PR outcome submission refused for one stated reason. The token, the
 * verifier and the body are read as evidence reads them, so their refusals
 * are evidence's own (`token-invalid`, `verifier-unknown`, …), with the
 * same codes and statuses.
 */
export class OutcomeError extends Error {
  readonly status: number;
  constructor(readonly code: OutcomeRejection) {
    super(code);
    this.status = outcomeRejections[code];
  }
}

/**
 * The API's error shape for a refusal of either kind, or null for anything
 * else, which the shared handler answers.
 */
export function outcomeFailure(error: unknown) {
  if (!(error instanceof OutcomeError || error instanceof EvidenceError))
    return null;
  return NextResponse.json(
    { error: { code: error.code, request_id: randomUUID() } },
    { status: error.status, headers: { "Cache-Control": "no-store" } },
  );
}
