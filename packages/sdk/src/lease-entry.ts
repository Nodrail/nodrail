// One run limit lease as the store keeps it, and how long it holds: the
// store's shape, apart from the lock and the writes (lease-store.ts).
import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import {
  ACTIVE_LEASE_SECONDS,
  CALL_LEASE_SECONDS,
  DISPATCH_LEASE_SECONDS,
} from "./coordination-rules.ts";
import { sessionRef } from "./session-ref.ts";

export const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
/** A session as a person names it to `nodrail leases release`. */
export const LEASE_REF = /^[0-9a-f]{12}$/;

export const entryShape = z.object({
  limit: z.string().min(1).max(63),
  /** The value's digest. */
  value: hex64,
  /** The session's ref (sessionRef). */
  session: z.string().regex(/^[0-9a-f]{32}$/),
  run: z.string().min(1).max(200),
  /** A dispatch's tool call, by digest; none for a session's own lease. */
  call: hex64.optional(),
  /** Held by a call a limit that counts calls covers (engine level 12). */
  kind: z.literal("call").optional(),
  /**
   * For a call: the subagent that made it, by digest; none for the main
   * agent's. A main turn's end gives back only the main agent's calls, as a
   * background subagent's run on past it.
   */
  agent: hex64.optional(),
  /** The admission that took it, by digest, to roll it back. */
  attempt: hex64.optional(),
  started_at: z.iso.datetime(),
  seen_at: z.iso.datetime(),
});
// Fields a later nodrail adds are read past, and dropped when rewritten.
export type Lease = z.infer<typeof entryShape>;
export const MAX_LEASES = 10000;
export const storeShape = z.object({
  leases: z.array(entryShape).max(MAX_LEASES),
});

export const digest = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");
export const fileOf = (directory: string) => join(directory, "leases.json");
export const BUSY = "The run limit leases are busy";
/** How long a lease holds after its session's last sign of life. */
export const windowOf = (lease: Lease) =>
  (lease.call === undefined
    ? ACTIVE_LEASE_SECONDS
    : lease.kind === "call"
      ? CALL_LEASE_SECONDS
      : DISPATCH_LEASE_SECONDS) * 1000;

/** The short ref of a session, as refusals and `nodrail leases list` show it. */
export const leaseRef = (sessionId: string) =>
  sessionRef(sessionId).slice(0, 12);

export const seenOf = (lease: Lease) => Date.parse(lease.seen_at);
export const leaseExpiry = (lease: Lease) => seenOf(lease) + windowOf(lease);

/**
 * Whether a lease still holds: its session was seen within a lease, and no
 * further ahead than one (a clock far ahead wrote it, or this one went
 * back), so no clock can keep a value held for good.
 */
export const current = (lease: Lease, now: Date) => {
  const left = leaseExpiry(lease) - now.getTime();
  return left > 0 && left <= 2 * windowOf(lease);
};
