import { deliverSoon } from "@/server/notifications/deliver-soon";
import { NextResponse, type NextRequest } from "next/server";
import { MAX_LIFECYCLE_BODY_BYTES } from "@/contracts/v1/job-lifecycle";
import { answer } from "@/server/http/api";
import { jsonBody, oidcToken } from "@/server/modules/evidence/request";
import { lifecycleFailure } from "@/server/modules/job-runs/errors";
import { ingestLifecycle } from "@/server/modules/job-runs/ingest";

/**
 * A job's attempt starting or ending, from its own GitHub Actions workflow:
 * authenticated by the workflow's OIDC token only, never a Nodrail token,
 * from a verifier an admin let send job runs. A refusal names its reason;
 * a retry of the same body changes nothing.
 */
export async function POST(request: NextRequest) {
  try {
    const token = oidcToken(request);
    const stored = await ingestLifecycle(
      token,
      await jsonBody(request, MAX_LIFECYCLE_BODY_BYTES),
      undefined,
      { onQueued: deliverSoon },
    );
    return NextResponse.json(stored, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return (
      lifecycleFailure(error) ?? answer("Job runs", () => Promise.reject(error))
    );
  }
}
