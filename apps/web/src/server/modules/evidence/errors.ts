import "server-only";
import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import {
  evidenceRejections,
  type EvidenceRejection,
} from "@/contracts/v1/evidence";

/** A submission refused for one stated reason; the HTTP status follows it. */
export class EvidenceError extends Error {
  readonly status: number;
  constructor(readonly code: EvidenceRejection) {
    super(code);
    this.status = evidenceRejections[code];
  }
}

/** A refusal of a CI submission in the API's error shape: its code only. */
export const refusalResponse = (refusal: { code: string; status: number }) =>
  NextResponse.json(
    { error: { code: refusal.code, request_id: randomUUID() } },
    { status: refusal.status, headers: { "Cache-Control": "no-store" } },
  );

/**
 * The API's error shape for an evidence refusal, or null for anything else,
 * which the shared handler answers.
 */
export function evidenceFailure(error: unknown) {
  if (!(error instanceof EvidenceError)) return null;
  return refusalResponse(error);
}
