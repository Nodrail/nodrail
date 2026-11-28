import "server-only";
import { NextResponse, type NextRequest } from "next/server";
import { MAX_OTLP_BODY_BYTES } from "@/contracts/v1/inventory";
import { AppError } from "@/server/db/context";

/** What each signal's partial success counts, by its JSON name. */
export type OtlpSignal = "spans" | "dataPoints" | "logRecords";

const rejectedField = {
  spans: "rejectedSpans",
  dataPoints: "rejectedDataPoints",
  logRecords: "rejectedLogRecords",
} as const;

const varint = (value: number) => {
  const bytes: number[] = [];
  do {
    bytes.push((value & 0x7f) | (value > 0x7f ? 0x80 : 0));
    value = Math.floor(value / 128);
  } while (value > 0);
  return bytes;
};

export const isProtobuf = (request: NextRequest) =>
  (request.headers.get("content-type") ?? "").startsWith(
    "application/x-protobuf",
  );

/**
 * An export body within MAX_OTLP_BODY_BYTES, decoded by `decode`; anything
 * too large or unreadable is INVALID_INPUT.
 */
export async function readOtlpExport<T>(
  request: NextRequest,
  decode: (body: Uint8Array, contentType: string) => T,
): Promise<T> {
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MAX_OTLP_BODY_BYTES) throw new AppError("INVALID_INPUT");
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.length > MAX_OTLP_BODY_BYTES) throw new AppError("INVALID_INPUT");
  try {
    return decode(body, request.headers.get("content-type") ?? "");
  } catch {
    throw new AppError("INVALID_INPUT");
  }
}

/**
 * Export<Signal>ServiceResponse, as the request was sent: partial success
 * { rejected_<signal> 1; error_message 2 } when some weren't kept, and
 * nothing otherwise.
 */
export function exportAnswer(
  rejected: number,
  protobuf: boolean,
  message: string,
  signal: OtlpSignal = "spans",
) {
  if (!protobuf)
    return NextResponse.json(
      rejected > 0
        ? {
            partialSuccess: {
              [rejectedField[signal]]: String(rejected),
              errorMessage: message,
            },
          }
        : {},
    );
  const text = [...new TextEncoder().encode(message)];
  const partial =
    rejected > 0
      ? [0x08, ...varint(rejected), 0x12, ...varint(text.length), ...text]
      : [];
  const body =
    partial.length > 0
      ? Uint8Array.from([0x0a, ...varint(partial.length), ...partial])
      : new Uint8Array();
  return new NextResponse(body, {
    headers: {
      "content-type": "application/x-protobuf",
      "cache-control": "no-store",
    },
  });
}
