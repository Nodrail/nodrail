import { NextResponse, type NextRequest } from "next/server";
import { MAX_EVIDENCE_BODY_BYTES } from "@/contracts/v1/evidence";
import { answer } from "@/server/http/api";
import { evidenceFailure } from "@/server/modules/evidence/errors";
import { ingestEvidence } from "@/server/modules/evidence/ingest";
import { jsonBody, oidcToken } from "@/server/modules/evidence/request";

/**
 * Evidence from a CI job: authenticated by its GitHub Actions
 * OIDC token only, never a Nodrail token. A refusal names its reason; a
 * retry of the same body answers the event already stored.
 */
export async function POST(request: NextRequest) {
  try {
    const token = oidcToken(request);
    const stored = await ingestEvidence(
      token,
      await jsonBody(request, MAX_EVIDENCE_BODY_BYTES),
    );
    return NextResponse.json(stored, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return (
      evidenceFailure(error) ?? answer("Evidence", () => Promise.reject(error))
    );
  }
}
