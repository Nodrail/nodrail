import "server-only";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
} from "node:crypto";

/**
 * A webhook's signing secret. The server must sign with it, so unlike a
 * token it can't be kept as a digest: it is sealed with AES-256-GCM under
 * the deployment's WEBHOOK_SECRETS_KEY, bound to its workspace and
 * endpoint, and only the delivery role may read the sealed text. A database
 * copy without the key holds no working secret. Without the key, no
 * endpoint can be added and none is delivered to.
 *
 * WEBHOOK_SECRETS_KEY is a key ring: comma-separated keys of 32 or more
 * characters. The first seals; every one opens what it sealed, found by
 * the key id in the sealed text (`v2:<key id>:<iv|tag|ciphertext>`). To
 * rotate, put a new key first and keep the old one after it until every
 * endpoint sealed with it has been replaced (deleted and added again).
 */

const VERSION = "v2";
const MIN_KEY_LENGTH = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

type Key = { id: string; key: Buffer };

const ringTexts = () =>
  (process.env.WEBHOOK_SECRETS_KEY ?? "")
    .split(",")
    .map((text) => text.trim())
    .filter(Boolean);

/**
 * `missing`: WEBHOOK_SECRETS_KEY is unset, so webhooks are off. `invalid`:
 * it is set, but a key in it is too short; webhooks are off until it is
 * fixed, and nothing queued is given up on. `configured`: it can sign.
 */
export type WebhookKeyState = "configured" | "missing" | "invalid";

export function webhookKeyState(): WebhookKeyState {
  const texts = ringTexts();
  if (!texts.length) return "missing";
  return texts.every((text) => text.length >= MIN_KEY_LENGTH)
    ? "configured"
    : "invalid";
}

/** The deployment's keys, the sealing one first; empty when not configured. */
function keyRing(): Key[] {
  // A short key anywhere means the ring is wrong: sign nothing with it.
  if (webhookKeyState() !== "configured") return [];
  const texts = ringTexts();
  return texts.map((text) => {
    const key = createHash("sha256")
      .update(`nodrail:webhook-secrets:${text}`)
      .digest();
    const id = createHash("sha256")
      .update(key)
      .update("nodrail:webhook-secrets:key-id")
      .digest("hex")
      .slice(0, 8);
    return { id, key };
  });
}

export const webhooksConfigured = () => keyRing().length > 0;

/** `whsec_` and 32 random bytes: what an admin is shown once. */
export const newWebhookSecret = () =>
  `whsec_${randomBytes(32).toString("base64url")}`;

const bound = (workspaceId: string, endpointId: string) =>
  Buffer.from(`${workspaceId}:${endpointId}`);

export function sealSecret(
  secret: string,
  where: { workspaceId: string; endpointId: string },
) {
  const [sealing] = keyRing();
  if (!sealing) throw new Error("WEBHOOK_SECRETS_KEY is not set");
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", sealing.key, iv, {
    authTagLength: TAG_BYTES,
  });
  cipher.setAAD(bound(where.workspaceId, where.endpointId));
  const sealed = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  const body = Buffer.concat([iv, cipher.getAuthTag(), sealed]);
  return `${VERSION}:${sealing.id}:${body.toString("base64url")}`;
}

/** The secret, or an error: unknown format or key, tampered, or moved. */
export function openSecret(
  sealed: string,
  where: { workspaceId: string; endpointId: string },
) {
  const [version, id, text] = sealed.split(":");
  if (version !== VERSION || !text) throw new Error("Unknown sealed secret");
  const opening = keyRing().find((key) => key.id === id);
  if (!opening) throw new Error("No key in WEBHOOK_SECRETS_KEY opens this");
  const raw = Buffer.from(text, "base64url");
  if (raw.length < IV_BYTES + TAG_BYTES) throw new Error("Truncated secret");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    opening.key,
    raw.subarray(0, IV_BYTES),
    { authTagLength: TAG_BYTES },
  );
  decipher.setAAD(bound(where.workspaceId, where.endpointId));
  decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([
    decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)),
    decipher.final(),
  ]).toString("utf8");
}

/**
 * `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`, keyed with the
 * secret exactly as shown, `whsec_` included.
 */
export function signatureHeader(secret: string, body: string, at: number) {
  const mac = createHmac("sha256", secret)
    .update(`${at}.${body}`)
    .digest("hex");
  return `t=${at},v1=${mac}`;
}
