import "server-only";
import type { NextRequest } from "next/server";
import { EvidenceError } from "./errors";

/**
 * What a CI job's request carries, read the same way for evidence and for
 * PR outcomes: its GitHub Actions OIDC token and a bounded JSON body.
 */

/** The GitHub Actions OIDC token, as `Authorization: Bearer <jwt>`. */
export function oidcToken(request: NextRequest) {
  const match = /^Bearer (\S+)$/.exec(
    request.headers.get("authorization") ?? "",
  );
  if (!match?.[1]) throw new EvidenceError("token-invalid");
  return match[1];
}

/** The JSON body, at most `maxBytes`. */
export async function jsonBody(
  request: NextRequest,
  maxBytes: number,
): Promise<unknown> {
  if (!request.headers.get("content-type")?.startsWith("application/json"))
    throw new EvidenceError("invalid-input");
  const text = await request.text();
  if (Buffer.byteLength(text) > maxBytes) throw new EvidenceError("too-large");
  try {
    return JSON.parse(text);
  } catch {
    throw new EvidenceError("invalid-input");
  }
}
