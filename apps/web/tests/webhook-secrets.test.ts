import { afterEach, describe, expect, test, vi } from "vitest";
import {
  newWebhookSecret,
  openSecret,
  sealSecret,
  webhookKeyState,
  webhooksConfigured,
} from "@/server/notifications/webhook-secrets";

const A = "a".repeat(32) + "-first-test-key";
const B = "b".repeat(32) + "-second-test-key";
const here = {
  workspaceId: "6f1c3c1e-6c55-4c9b-9a65-0d1f0c5b8a10",
  endpointId: "7f1c3c1e-6c55-4c9b-9a65-0d1f0c5b8a10",
};

afterEach(() => vi.unstubAllEnvs());

describe("sealed webhook secrets", () => {
  test("open where they were sealed, and nowhere else", () => {
    vi.stubEnv("WEBHOOK_SECRETS_KEY", A);
    const secret = newWebhookSecret();
    const sealed = sealSecret(secret, here);
    expect(sealed).toMatch(/^v2:[0-9a-f]{8}:[A-Za-z0-9_-]+$/);
    expect(openSecret(sealed, here)).toBe(secret);
    // Copied onto another endpoint or workspace: the AAD doesn't match.
    expect(() =>
      openSecret(sealed, { ...here, endpointId: here.workspaceId }),
    ).toThrow();
    expect(() =>
      openSecret(sealed, { ...here, workspaceId: here.endpointId }),
    ).toThrow();
  });

  test("a truncated or altered one never opens", () => {
    vi.stubEnv("WEBHOOK_SECRETS_KEY", A);
    const sealed = sealSecret(newWebhookSecret(), here);
    const [version, id, body] = sealed.split(":") as [string, string, string];
    const raw = Buffer.from(body, "base64url");
    const as = (bytes: Buffer) =>
      `${version}:${id}:${bytes.toString("base64url")}`;
    for (const cut of [0, 12, 27, 28, raw.length - 1])
      expect(
        () => openSecret(as(raw.subarray(0, cut)), here),
        `${cut}`,
      ).toThrow();
    const flipped = Buffer.from(raw);
    flipped[raw.length - 1]! ^= 1;
    expect(() => openSecret(as(flipped), here)).toThrow();
    expect(() => openSecret(sealed.replace("v2:", "v1:"), here)).toThrow();
  });

  test("a key ring rotates: the first key seals, every key opens its own", () => {
    vi.stubEnv("WEBHOOK_SECRETS_KEY", A);
    const old = sealSecret("whsec_old", here);
    vi.stubEnv("WEBHOOK_SECRETS_KEY", `${B}, ${A}`);
    expect(openSecret(old, here)).toBe("whsec_old");
    const fresh = sealSecret("whsec_new", here);
    expect(fresh.split(":")[1]).not.toBe(old.split(":")[1]);
    vi.stubEnv("WEBHOOK_SECRETS_KEY", B);
    expect(openSecret(fresh, here)).toBe("whsec_new");
    expect(() => openSecret(old, here)).toThrow(/No key/);
  });

  test("no key, or a short one in the ring, is not configured", () => {
    for (const ring of ["", " , ", "short", `${A},short`]) {
      vi.stubEnv("WEBHOOK_SECRETS_KEY", ring);
      expect(webhooksConfigured(), ring).toBe(false);
      expect(() => sealSecret("whsec_x", here)).toThrow();
    }
    vi.stubEnv("WEBHOOK_SECRETS_KEY", `${A},${B}`);
    expect(webhooksConfigured()).toBe(true);
    expect(webhookKeyState()).toBe("configured");
    vi.stubEnv("WEBHOOK_SECRETS_KEY", " , ");
    expect(webhookKeyState()).toBe("missing");
    vi.stubEnv("WEBHOOK_SECRETS_KEY", `${A},short`);
    expect(webhookKeyState()).toBe("invalid");
  });
});
