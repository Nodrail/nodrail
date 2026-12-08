import "server-only";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import {
  EVENT_ID_HEADER,
  EVENT_TYPE_HEADER,
  SIGNATURE_HEADER,
  type WebhookEnvelope,
} from "@/contracts/v1/webhooks";
import {
  addressAllowed,
  localhostAllowed,
  urlProblem,
} from "./webhook-address";
import { signatureHeader } from "./webhook-secrets";

/** One whole delivery, connection to last byte read. */
export const WEBHOOK_TIMEOUT_MS = 10_000;
/** A receiver's answer is read up to this much, then the connection closes. */
export const RESPONSE_CAP_BYTES = 64 * 1024;

/** Why a delivery failed, as kept on its row: a code, never the response. */
export class WebhookError extends Error {
  override name = "WebhookError";
  constructor(readonly code: string) {
    super(code);
  }
}

export type Resolver = (
  hostname: string,
  done: (error: Error | null, addresses: LookupAddress[]) => void,
) => void;

const systemResolver: Resolver = (hostname, done) =>
  dnsLookup(hostname, { all: true, verbatim: true }, done);

/**
 * Resolves as the connection does, and refuses the connection unless every
 * address the name has now is allowed: the check and the connect use the
 * same answer, so a name can't pass with one address and connect to another.
 */
function guardedLookup(
  resolve: Resolver,
  allowLoopback: boolean,
): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, (error, addresses) => {
      if (error || !addresses.length)
        return callback(error ?? new WebhookError("dns"), "", 4);
      if (
        !addresses.every(({ address }) =>
          addressAllowed(address, allowLoopback),
        )
      )
        return callback(new WebhookError("refused_address"), "", 4);
      const wanted = options.family === 6 ? 6 : options.family === 4 ? 4 : 0;
      const usable = addresses.filter(
        ({ family }) => wanted === 0 || family === wanted,
      );
      if (!usable.length) return callback(new WebhookError("dns"), "", 4);
      if (options.all) return callback(null, usable);
      callback(null, usable[0]!.address, usable[0]!.family);
    });
  };
}

export type OutgoingWebhook = {
  url: string;
  secret: string;
  envelope: WebhookEnvelope;
};

export type SendWebhook = (
  delivery: OutgoingWebhook,
  signal?: AbortSignal,
) => Promise<void>;

/** What a test may change: the resolver, the clock, the time allowed. */
export type SenderOptions = {
  resolve?: Resolver;
  now?: () => number;
  timeoutMs?: number;
  allowLoopback?: boolean;
};

const codeOf = (error: unknown) => {
  if (error instanceof WebhookError) return error;
  const code = (error as { code?: unknown })?.code;
  if (error instanceof Error && error.name === "AbortError")
    return new WebhookError("timeout");
  if (code === "ECONNREFUSED") return new WebhookError("connection_refused");
  if (
    typeof code === "string" &&
    /^(ERR_TLS|CERT_|UNABLE_|DEPTH_|SELF_SIGNED)/.test(code)
  )
    return new WebhookError("tls");
  if (code === "ENOTFOUND" || code === "EAI_AGAIN")
    return new WebhookError("dns");
  return new WebhookError("connection");
};

/**
 * Posts the envelope, signed, to the endpoint. Delivered only on a 2xx; a
 * redirect is a failure and never followed, so where it points is never
 * reached. The answer's body is read up to RESPONSE_CAP_BYTES and dropped.
 */
export function webhookSender(options: SenderOptions = {}): SendWebhook {
  const resolve = options.resolve ?? systemResolver;
  return async ({ url, secret, envelope }, signal) => {
    const allowLoopback = options.allowLoopback ?? localhostAllowed();
    // A literal address never goes through the lookup: urlProblem checks it.
    if (urlProblem(url, allowLoopback)) throw new WebhookError("refused_url");
    const target = new URL(url);
    const body = JSON.stringify(envelope);
    const at = Math.floor((options.now ?? Date.now)() / 1000);
    const timeout = AbortSignal.timeout(
      options.timeoutMs ?? WEBHOOK_TIMEOUT_MS,
    );
    const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const request = target.protocol === "https:" ? httpsRequest : httpRequest;
    const status = await new Promise<number>((settle, fail) => {
      const outgoing = request(
        target,
        {
          method: "POST",
          agent: false,
          signal: abort,
          lookup: guardedLookup(resolve, allowLoopback),
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
            "User-Agent": "Nodrail-Webhooks/1",
            [SIGNATURE_HEADER]: signatureHeader(secret, body, at),
            [EVENT_ID_HEADER]: envelope.id,
            [EVENT_TYPE_HEADER]: envelope.type,
          },
        },
        (response) => {
          let read = 0;
          const done = () => settle(response.statusCode ?? 0);
          response.on("data", (chunk: Buffer) => {
            read += chunk.length;
            if (read > RESPONSE_CAP_BYTES) {
              response.destroy();
              done();
            }
          });
          response.on("end", done);
          response.on("error", (error) => fail(codeOf(error)));
          response.on("close", done);
        },
      );
      outgoing.on("error", (error) => fail(codeOf(error)));
      outgoing.end(body);
    });
    if (status >= 300 && status < 400) throw new WebhookError("redirect");
    if (status < 200 || status >= 300) throw new WebhookError(`http_${status}`);
  };
}

export const sendWebhook = webhookSender();
