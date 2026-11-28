import { decodeSpans } from "@nodrail/sdk";
import type { NextRequest, NextResponse } from "next/server";
import { AppError } from "@/server/db/context";
import { withPersonalToken } from "@/server/db/token-context";
import { answer, bearerToken } from "@/server/http/api";
import {
  exportAnswer,
  isProtobuf,
  readOtlpExport,
} from "@/server/http/otlp-answer";
import {
  ingestReports,
  type IngestResult,
} from "@/server/modules/reporting/ingest";
import { defaultEnvironment } from "@/server/public-api/route";

const environmentSlug = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * OTLP/HTTP traces, for the team's inventory: point a project's
 * `telemetry:` here with a reporting token (`inventory:write`). Each
 * `nodrail.observation` span becomes the token's person's report;
 * `?environment=<slug>` picks the environment, or the default one.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  let result: IngestResult | undefined;
  const failed = await answer("OTLP", async () => {
    const token = bearerToken(request);
    const environment = request.nextUrl.searchParams.get("environment");
    if (environment !== null && !environmentSlug.test(environment))
      throw new AppError("INVALID_INPUT");
    // The token first: a caller without one learns nothing about the body.
    result = await withPersonalToken(
      token,
      { scope: "inventory:write", access: "write" },
      async (context) =>
        ingestReports(
          context,
          environment ?? (await defaultEnvironment(context)),
          await readOtlpExport(request, decodeSpans),
        ),
    );
    return {};
  });
  if (result === undefined) return failed;
  return exportAnswer(
    result.rejected,
    isProtobuf(request),
    "spans the reporting contract doesn't read were not kept",
  );
}
