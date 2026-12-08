// A local OIDC issuer standing in for GitHub Actions: its own key pair and
// JWKS served over HTTP, tokens signed with it (never a real GitHub token),
// and the claims a job's token carries. Evidence and PR outcomes use it.
import {
  generateKeyPairSync,
  randomUUID,
  sign,
  type KeyObject,
} from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect } from "vitest";
import { GITHUB_ACTIONS_ISSUER } from "@/contracts/v1/evidence";
import { jwksKeySource, type KeySource } from "@/server/modules/evidence/oidc";

export const ORIGIN = "https://nodrail.test";
process.env.APP_ORIGIN = ORIGIN;

export const REPOSITORY_ID = "424242";
export const REPOSITORY = "acme/ci";
export const WORKFLOW =
  "acme/ci/.github/workflows/evidence.yml@refs/heads/main";
export const KID = "test-key-1";

const issuer = generateKeyPairSync("rsa", { modulusLength: 2048 });
/** Another key pair: what it signs, the issuer never did. */
export const forger = generateKeyPairSync("rsa", { modulusLength: 2048 });

/** The issuer's keys, served for the suite that calls it. */
export function useIssuer() {
  const served: { keys: KeySource } = {
    keys: () => Promise.reject(new Error("the issuer isn't serving yet")),
  };
  const server = createServer((_, response) => {
    const jwk = { ...issuer.publicKey.export({ format: "jwk" }), kid: KID };
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ keys: [jwk] }));
  });
  beforeAll(async () => {
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    served.keys = jwksKeySource(`http://127.0.0.1:${port}/jwks`);
  });
  afterAll(() => new Promise<void>((done) => server.close(() => done())));
  return served;
}

const b64 = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

/** A token with these claims, signed by the issuer unless `key` says otherwise. */
export function jwt(
  claims: Record<string, unknown>,
  options: { key?: KeyObject; header?: Record<string, unknown> } = {},
) {
  const head = b64(options.header ?? { alg: "RS256", kid: KID, typ: "JWT" });
  const body = b64(claims);
  const signature = sign(
    "RSA-SHA256",
    Buffer.from(`${head}.${body}`),
    options.key ?? issuer.privateKey,
  ).toString("base64url");
  return `${head}.${body}.${signature}`;
}

export const now = () => Math.floor(Date.now() / 1000);

/** What a push job's token in `acme/ci` says, for this workspace. */
export const actionsClaims = (
  workspace: string,
  overrides: Record<string, unknown> = {},
) => ({
  iss: GITHUB_ACTIONS_ISSUER,
  aud: `${ORIGIN}/w/${workspace}`,
  exp: now() + 300,
  iat: now(),
  nbf: now(),
  jti: randomUUID(),
  sha: "0".repeat(40),
  ref: "refs/heads/main",
  repository: REPOSITORY,
  repository_id: REPOSITORY_ID,
  job_workflow_ref: WORKFLOW,
  run_id: "1",
  run_attempt: "1",
  event_name: "push",
  actor_id: "77",
  ...overrides,
});

/** POSTs a raw body to a CI route, as a job would. */
export const ciPost =
  (route: (request: NextRequest) => Promise<Response>, path: string) =>
  (body: string, headers: Record<string, string>) =>
    route(
      new NextRequest(`${ORIGIN}/api/v1/${path}`, {
        method: "POST",
        body,
        headers: { "content-type": "application/json", ...headers },
      }),
    );

/** A CI route refuses a missing token and a body over `maxBytes`, by code. */
export async function refusesUnsigned(
  post: ReturnType<typeof ciPost>,
  maxBytes: number,
) {
  const missing = await post("{}", {});
  expect(missing.status).toBe(401);
  expect(await missing.json()).toMatchObject({
    error: { code: "token-invalid" },
  });
  const big = await post(JSON.stringify({ value: "x".repeat(maxBytes) }), {
    authorization: "Bearer a.b.c",
  });
  expect(big.status).toBe(413);
  expect(await big.json()).toMatchObject({ error: { code: "too-large" } });
}

/** A CI route refuses as above, and a body that isn't JSON as invalid. */
export async function refusesMalformed(
  post: ReturnType<typeof ciPost>,
  maxBytes: number,
) {
  await refusesUnsigned(post, maxBytes);
  const text = await post("not json", { authorization: "Bearer a.b.c" });
  expect(text.status).toBe(422);
}
