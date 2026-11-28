import { NextResponse, type NextRequest } from "next/server";
import { MAX_OUTCOME_BODY_BYTES } from "@/contracts/v1/outcomes";
import { outcomesQuery } from "@/contracts/v1/public-api";
import { answer } from "@/server/http/api";
import { jsonBody, oidcToken } from "@/server/modules/evidence/request";
import { outcomeFailure } from "@/server/modules/outcomes/errors";
import { ingestOutcomes } from "@/server/modules/outcomes/ingest";
import { listOutcomes } from "@/server/modules/outcomes/reads";
import { publicRoute } from "@/server/public-api/route";

/** Merged PRs in the window, newest first, with their run's measured cost. */
export const GET = publicRoute(
  { scope: "read", access: "read", query: outcomesQuery },
  (context, call) => listOutcomes(context, call.environment, call.query.range),
);

/**
 * PR outcomes from a CI job: authenticated by its GitHub Actions OIDC token
 * only, never a Nodrail token, from a verifier an admin let send them. A
 * refusal names its reason; a retry of the same body changes nothing.
 */
export async function POST(request: NextRequest) {
  try {
    const token = oidcToken(request);
    const stored = await ingestOutcomes(
      token,
      await jsonBody(request, MAX_OUTCOME_BODY_BYTES),
    );
    return NextResponse.json(stored, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return (
      outcomeFailure(error) ??
      answer("PR outcomes", () => Promise.reject(error))
    );
  }
}
