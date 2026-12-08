import "server-only";
import { randomUUID } from "node:crypto";
import { fingerprint } from "@nodrail/sdk/protocol";
import type { ActionsClaims } from "./oidc";
import { trustedVerifiers, useToken, type Scope } from "./ingest";

/**
 * For a CI route that takes one kind of report from verifiers an admin let
 * send it (`keep`): the first such verifier for the token in the body's
 * environment, with the token spent on this body.
 */
export async function spendToken(
  scope: Scope,
  claims: ActionsClaims,
  body: { environment: string },
  keep: NonNullable<Parameters<typeof trustedVerifiers>[3]>,
) {
  const { verifiers, environmentId } = await trustedVerifiers(
    scope,
    claims,
    body.environment,
    keep,
  );
  const verifier = verifiers[0]!;
  await useToken(scope, {
    verifierId: verifier.id,
    jti: claims.jti,
    bodyDigest: fingerprint(body),
    eventId: randomUUID(),
    expiresAt: claims.exp,
  });
  return { verifier, environmentId };
}
