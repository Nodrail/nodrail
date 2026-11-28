import "server-only";
import type { NextRequest, NextResponse } from "next/server";
import { answer, bearerToken } from "@/server/http/api";
import {
  exportAnswer,
  isProtobuf,
  readOtlpExport,
  type OtlpSignal,
} from "@/server/http/otlp-answer";
import { withTelemetryWriter } from "@/server/http/telemetry-auth";
import type { Allowed } from "./allowlist";
import { ingestUsage, type UsageIngest } from "./ingest";

/**
 * One OTLP/HTTP usage route: the credential first, so a caller without one
 * learns nothing about the body; then the export, its allowed points, and
 * the partial-success answer of its signal.
 */
export function usageRoute<T>(input: {
  signal: Exclude<OtlpSignal, "spans">;
  decode: (body: Uint8Array, contentType: string) => T;
  allowed: (decoded: T) => Allowed[];
  received: (decoded: T) => number;
}) {
  return async (request: NextRequest): Promise<NextResponse> => {
    let result: UsageIngest | undefined;
    const failed = await answer("OTLP", async () => {
      const token = bearerToken(request);
      result = await withTelemetryWriter(token, async (writer) => {
        const decoded = await readOtlpExport(request, input.decode);
        return ingestUsage(
          writer,
          input.allowed(decoded),
          input.received(decoded),
        );
      });
      return {};
    });
    if (result === undefined) return failed;
    return exportAnswer(
      result.rejected,
      isProtobuf(request),
      "usage points Nodrail keeps but couldn't read were not kept",
      input.signal,
    );
  };
}
