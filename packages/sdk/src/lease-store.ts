// The run limits a hook counts without a control plane: one lease store per
// Git clone (the shared git folder, so every worktree sees it; never
// committed), keyed by limit and value. A lease is held by a session (a
// limit that counts sessions or runs) or by one of its dispatches (one that
// counts dispatches). One policy for all: a lease holds until
// ACTIVE_LEASE_SECONDS after its session's last sign of life, and each sign
// of life renews the session's leases, rewriting them at most once a
// RENEW_SECONDS. What ends sooner gives its lease back: a dispatch's
// outcome, its session's turn or end, a session refused or moved to
// another value, a run stopped (`nodrail stop`). Changed under one lock and
// written whole (temporary file, then rename), so a reader never sees half
// a store; values and session ids are kept only as digests.
import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  ACTIVE_LEASE_SECONDS,
  type RunLimitCount,
} from "./coordination-rules.ts";
import { LOCK_WAIT_MS } from "./ledger.ts";
import { withProcessLock } from "./local-lock.ts";
import { sessionRef } from "./session-ref.ts";

/** How often a sign of life rewrites a session's leases. */
export const RENEW_SECONDS = 60;

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
/** A session as a person names it to `nodrail leases release`. */
export const LEASE_REF = /^[0-9a-f]{12}$/;

const entryShape = z
  .object({
    limit: z.string().min(1).max(63),
    /** The value's digest. */
    value: hex64,
    /** The session's ref (sessionRef). */
    session: z.string().regex(/^[0-9a-f]{32}$/),
    run: z.string().min(1).max(200),
    /** A dispatch's tool call, by digest; none for a session's own lease. */
    call: hex64.optional(),
    /** The admission that took it, by digest, to roll it back. */
    attempt: hex64.optional(),
    started_at: z.iso.datetime(),
    seen_at: z.iso.datetime(),
  })
  .strict();
export type Lease = z.infer<typeof entryShape>;
const MAX_LEASES = 10000;
const storeShape = z
  .object({ leases: z.array(entryShape).max(MAX_LEASES) })
  .strict();

const digest = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");
const fileOf = (directory: string) => join(directory, "leases.json");
const BUSY = "The run limit leases are busy";
const LEASE_MS = ACTIVE_LEASE_SECONDS * 1000;

/** The short ref of a session, as refusals and `nodrail leases list` show it. */
export const leaseRef = (sessionId: string) =>
  sessionRef(sessionId).slice(0, 12);

const seenOf = (lease: Lease) => Date.parse(lease.seen_at);
export const leaseExpiry = (lease: Lease) => seenOf(lease) + LEASE_MS;

/**
 * Whether a lease still holds: its session was seen within a lease, and no
 * further ahead than one (a clock far ahead wrote it, or this one went
 * back), so no clock can keep a value held for good.
 */
const current = (lease: Lease, now: Date) => {
  const left = leaseExpiry(lease) - now.getTime();
  return left > 0 && left <= 2 * LEASE_MS;
};

function read(file: string): Lease[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  // A store that can't be read is never taken for an empty one.
  return storeShape.parse(JSON.parse(text)).leases;
}

function write(file: string, leases: Lease[]) {
  if (!leases.length) {
    rmSync(file, { force: true });
    return;
  }
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify({ leases }), {
      flag: "wx",
      mode: 0o600,
    });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Changes the store under its lock: `change` returns the leases to keep, or null for none changed. */
function changing<T>(
  directory: string,
  change: (leases: Lease[]) => { leases: Lease[] | null; result: T },
) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = fileOf(directory);
  return withProcessLock(
    `${file}.lock`,
    () => {
      const { leases, result } = change(read(file));
      if (leases) write(file, leases);
      return result;
    },
    undefined,
    { wait: LOCK_WAIT_MS, busy: BUSY },
  );
}

/** A limit as the store counts it. */
export type LeaseLimit = {
  id: string;
  max: number;
  mode?: "warn";
  count: RunLimitCount;
};

/** One limit a call is counted under: its value, and for a dispatch its tool call. */
export type LeaseClaim = { limit: LeaseLimit; value: string; call?: string };

/** A limit full for this call, with the oldest lease that fills it. */
export type FullLease = { limit: LeaseLimit; active: number; holder: Lease };

type Admitting = {
  session: string;
  run: string;
  now: Date;
  claims: readonly LeaseClaim[];
  /**
   * Limits counted here that count sessions or runs: a session holds a
   * lease in each only on the value it claims now, so one whose value
   * moved, or whose run has none, gives the old one back.
   */
  counted: readonly string[];
  attempt?: string;
  /** Whether a lease's run was stopped: it has let go. */
  stopped?: (run: string) => boolean;
};

/** What fills one claim's (limit, value) ahead of this call. */
function standing(leases: Lease[], claim: LeaseClaim, mine: Mine) {
  const value = digest(claim.value);
  const dispatches = claim.limit.count === "dispatches";
  const held = leases
    .filter(
      (lease) =>
        lease.limit === claim.limit.id &&
        lease.value === value &&
        (lease.call !== undefined) === dispatches,
    )
    .sort((a, b) => a.started_at.localeCompare(b.started_at));
  const unitOf = (lease: Lease) =>
    dispatches
      ? lease.call!
      : claim.limit.count === "runs"
        ? lease.run
        : lease.session;
  const own = dispatches
    ? digest(claim.call ?? "")
    : claim.limit.count === "runs"
      ? mine.run
      : mine.session;
  const units: { unit: string; lease: Lease }[] = [];
  for (const lease of held)
    if (!units.some((each) => each.unit === unitOf(lease)))
      units.push({ unit: unitOf(lease), lease });
  const at = units.findIndex((each) => each.unit === own);
  const ahead = at < 0 ? units : units.slice(0, at);
  const ownLease = held.find(
    (lease) =>
      lease.session === mine.session &&
      (dispatches ? lease.call === own : true),
  );
  return { value, ahead, ownLease };
}

type Mine = { session: string; run: string };

/**
 * The store after this call's admission: the leases kept, the limits full
 * for it, and whether it took a lease. A call among the first `max` holders
 * of a value keeps its place; a new one takes one when no limit that denies
 * is full (one that only warns lets it in, counted). A refused session
 * holds no session lease at all: it does no work. Its dispatches stay
 * until they end.
 */
function admitted(stored: Lease[], input: Admitting) {
  const { now } = input;
  const mine: Mine = { session: sessionRef(input.session), run: input.run };
  const claimed = new Set(
    input.claims.map((claim) => `${claim.limit.id}\n${digest(claim.value)}`),
  );
  // A run stopped elsewhere has let go; only the values claimed are asked.
  const live = stored.filter(
    (lease) =>
      current(lease, now) &&
      (lease.session === mine.session ||
        !claimed.has(`${lease.limit}\n${lease.value}`) ||
        !input.stopped?.(lease.run)),
  );
  const claims = input.claims.map((claim) => ({
    claim,
    ...standing(live, claim, mine),
  }));
  const full: FullLease[] = claims.flatMap(({ claim, ahead }) =>
    ahead.length >= claim.limit.max
      ? [{ limit: claim.limit, active: ahead.length, holder: ahead[0]!.lease }]
      : [],
  );
  const denies = full.filter(({ limit }) => limit.mode !== "warn");
  const refused = denies.length > 0;
  // Refused for its session (not one dispatch): it holds no place at all.
  const sessionRefused = denies.some(
    ({ limit }) => limit.count !== "dispatches",
  );
  const counted = new Set(input.counted);
  const at = now.toISOString();
  const due = (lease: Lease) =>
    seenOf(lease) + RENEW_SECONDS * 1000 <= now.getTime();
  let changed = live.length !== stored.length;
  const leases = live.flatMap((lease) => {
    if (lease.session !== mine.session) return [lease];
    if (lease.call === undefined) {
      const kept =
        !sessionRefused &&
        (!counted.has(lease.limit) ||
          claimed.has(`${lease.limit}\n${lease.value}`));
      if (!kept) {
        changed = true;
        return [];
      }
    }
    if (!due(lease)) return [lease];
    changed = true;
    return [{ ...lease, run: lease.call ? lease.run : input.run, seen_at: at }];
  });
  let created = false;
  if (!refused)
    for (const { claim, value, ownLease } of claims) {
      if (ownLease) continue;
      created = true;
      leases.push({
        limit: claim.limit.id,
        value,
        session: mine.session,
        run: input.run,
        ...(claim.call ? { call: digest(claim.call) } : {}),
        ...(input.attempt ? { attempt: digest(input.attempt) } : {}),
        started_at: at,
        seen_at: at,
      });
    }
  if (leases.length > MAX_LEASES)
    throw new Error("The run limit lease store is full.");
  return { leases: changed || created ? leases : null, full, created };
}

/**
 * Takes, renews or gives back this call's leases under every limit it is
 * counted by, and names the limits that are full for it. Read without the
 * lock first, as the store is only ever replaced whole: a call that changes
 * nothing (it holds its places, and renewed them lately) takes no lock.
 */
export function admitLeases(directory: string, input: Admitting) {
  let unlocked: ReturnType<typeof admitted> | null = null;
  try {
    unlocked = admitted(read(fileOf(directory)), input);
  } catch {
    // Unreadable without the lock: the locked read below says why.
  }
  if (unlocked && !unlocked.leases)
    return { full: unlocked.full, created: false };
  return changing(directory, (stored) => {
    const { leases, full, created } = admitted(stored, input);
    return { leases, result: { full, created } };
  });
}

/**
 * A sign of life of a session: its leases are renewed, so they don't
 * expire while it works. Best effort, and no lock at all when nothing is
 * due.
 */
export function renewLeases(
  directory: string,
  sessionId: string,
  now: Date,
): number {
  const session = sessionRef(sessionId);
  const due = (leases: Lease[]) =>
    leases.some(
      (lease) =>
        lease.session === session &&
        seenOf(lease) + RENEW_SECONDS * 1000 <= now.getTime(),
    );
  try {
    if (!due(read(fileOf(directory)))) return 0;
  } catch {
    // Unreadable without the lock: the locked read below says why.
  }
  return changing(directory, (leases) => {
    if (!due(leases)) return { leases: null, result: 0 };
    const at = now.toISOString();
    const mine = leases.filter((lease) => lease.session === session).length;
    return {
      leases: leases.map((lease) =>
        lease.session === session ? { ...lease, seen_at: at } : lease,
      ),
      result: mine,
    };
  });
}

/** Busy on every try: a hook that holds the lock this long is stuck. */
const RELEASE_TRIES = 3;

/** What to give back: a session's (by id or short ref), a dispatch's, or an admission's. */
export type LeaseRelease =
  | { session: string; dispatches?: boolean }
  | { session: string; call: string }
  | { attempt: string };

function matcher(release: LeaseRelease) {
  if ("attempt" in release) {
    const attempt = digest(release.attempt);
    return (lease: Lease) => lease.attempt === attempt;
  }
  const byRef = LEASE_REF.test(release.session);
  const session = byRef ? release.session : sessionRef(release.session);
  const mine = (lease: Lease) =>
    byRef ? lease.session.startsWith(session) : lease.session === session;
  if ("call" in release) {
    const call = digest(release.call);
    return (lease: Lease) => mine(lease) && lease.call === call;
  }
  return (lease: Lease) =>
    mine(lease) && (!release.dispatches || lease.call !== undefined);
}

/**
 * Gives leases back now, rather than when they run out; how many. A release
 * that finds the store busy tries again, as a missed one keeps its place
 * counted until it expires.
 */
export function releaseLeases(directory: string, release: LeaseRelease) {
  const drop = matcher(release);
  try {
    if (!read(fileOf(directory)).some(drop)) return 0;
  } catch {
    // Unreadable without the lock: the locked read below says why.
  }
  for (let attempt = 1; ; attempt++) {
    try {
      return changing(directory, (leases) => {
        const kept = leases.filter((lease) => !drop(lease));
        return {
          leases: kept.length === leases.length ? null : kept,
          result: leases.length - kept.length,
        };
      });
    } catch (error) {
      if (
        attempt >= RELEASE_TRIES ||
        !(error as Error).message.startsWith(BUSY)
      )
        throw error;
    }
  }
}

/** The leases held now, oldest first, as `nodrail leases list` shows them. */
export function listLeases(directory: string, now: Date) {
  return read(fileOf(directory))
    .map((lease) => ({
      session: lease.session.slice(0, 12),
      limit: lease.limit,
      holds: lease.call ? ("dispatch" as const) : ("session" as const),
      run: lease.run,
      started_at: lease.started_at,
      last_seen_at: lease.seen_at,
      expires_at: new Date(leaseExpiry(lease)).toISOString(),
      expired: !current(lease, now),
    }))
    .sort((a, b) => a.started_at.localeCompare(b.started_at));
}
