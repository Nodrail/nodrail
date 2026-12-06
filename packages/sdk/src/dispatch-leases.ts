// In-flight synchronous Claude Agent dispatches for a local grouped run
// limit. A lease is released by its matching PostToolUse/Failure, or by its
// parent session's Stop or SessionEnd: a synchronous dispatch never outlives
// the turn that made it, so a claim the turn ends with never ran (the person
// rejected it at the permission prompt, another hook denied it, or the turn
// was interrupted). A session that resumes releases what its earlier process
// held. As a last resort a lease expires DISPATCH_EXPIRY_SECONDS after its
// session's last sign of life: each event of the session (its calls and its
// subagents' calls, prompts, notices) renews it, so only a session that has
// gone quiet that long, such as one whose process crashed, loses its claims.
import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { HookResult } from "./actions.ts";
import { nonEmptyText } from "./text.ts";
import { ACTIVE_LEASE_SECONDS } from "./coordination-rules.ts";
import { withFileLock } from "./ledger.ts";
import { nodrailDirectory, type Environment } from "./run-key.ts";
import { sessionRef } from "./session-ref.ts";

/**
 * How long a dispatch lease outlives its session's last sign of life. A
 * live subagent shows one at least every tool call, so an hour of silence
 * is usually a session that is gone. A live one can be that quiet too, and
 * then loses its slot: a permission prompt left waiting, a long MCP call, a
 * shell timeout raised past an hour, a laptop asleep.
 */
export const DISPATCH_EXPIRY_SECONDS = 3600;

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
/** A session as a person names it to `nodrail dispatch release`. */
export const DISPATCH_REF = /^[0-9a-f]{12}$/;

const entryShape = z
  .object({
    group: hex64,
    call: hex64,
    tool_call: hex64,
    session: hex64,
    attempt: hex64,
    started_at: z.iso.datetime(),
    unknown_after: z.iso.datetime(),
    /** Optional only for leases written before these were kept. */
    ref: z.string().regex(DISPATCH_REF).optional(),
    limit: z.string().min(1).max(63).optional(),
    seen_at: z.iso.datetime().optional(),
  })
  .strict();
const maxEntries = 10000;
const fileShape = z
  .object({ entries: z.array(entryShape).max(maxEntries) })
  .strict();

export type DispatchLease = z.infer<typeof entryShape>;

const digest = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");
const fileOf = (directory: string) => join(directory, "dispatch-leases.json");
const BUSY = "The dispatch lease is busy";

/** The short ref of a parent session, as refusals and `dispatch list` show it. */
export const dispatchRef = (sessionId: string) =>
  sessionRef(sessionId).slice(0, 12);

const seenOf = (entry: DispatchLease) =>
  Date.parse(entry.seen_at ?? entry.started_at);
const expired = (entry: DispatchLease, now: Date) =>
  seenOf(entry) + DISPATCH_EXPIRY_SECONDS * 1000 <= now.getTime();

function read(file: string): DispatchLease[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  // Corrupt state must never be treated as an empty counter.
  return fileShape.parse(JSON.parse(text)).entries;
}

function write(file: string, entries: DispatchLease[]) {
  if (!entries.length) {
    rmSync(file, { force: true });
    return;
  }
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify({ entries }), {
      flag: "wx",
      mode: 0o600,
    });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Busy on every try: a hook that holds the lock this long is stuck. */
const RELEASE_TRIES = 3;

/**
 * Takes out the leases `drop` names, under the lock; how many it took. A
 * release that finds the lock busy tries again, as a missed release keeps
 * a slot counted until Stop, SessionEnd or expiry.
 */
function remove(
  directory: string,
  drop: (entry: DispatchLease) => boolean,
): number {
  const file = fileOf(directory);
  if (!existsSync(file)) return 0;
  for (let attempt = 1; ; attempt++) {
    try {
      return withFileLock(`${file}.lock`, BUSY, () => {
        const entries = read(file);
        const kept = entries.filter((entry) => !drop(entry));
        if (kept.length !== entries.length) write(file, kept);
        return entries.length - kept.length;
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

export type DispatchClaim =
  | { admitted: true; active: number; created: boolean }
  | {
      admitted: false;
      active: number;
      holder: DispatchLease;
      unknown: boolean;
    };

/** Atomically claims one in-flight dispatch slot for a validated field. */
export function claimDispatch(
  directory: string,
  input: {
    limit: string;
    field: string;
    value: string | number | boolean;
    callId: string;
    sessionId: string;
    max: number;
    now: Date;
    attemptId: string;
  },
): DispatchClaim {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = fileOf(directory);
  const group = digest(JSON.stringify([input.limit, input.field, input.value]));
  const toolCall = digest(input.callId);
  const call = digest(JSON.stringify([input.limit, input.callId]));
  const session = digest(input.sessionId);
  return withFileLock(`${file}.lock`, BUSY, () => {
    const stored = read(file);
    // A lease past its expiry is a session long gone: it no longer counts.
    const entries = stored.filter((entry) => !expired(entry, input.now));
    const mine = entries.find((entry) => entry.call === call);
    const same = entries.filter((entry) => entry.group === group);
    if (mine) {
      if (mine.group !== group || mine.session !== session)
        throw new Error(
          "This dispatch id already holds a different group slot.",
        );
      if (entries.length !== stored.length) write(file, entries);
      return { admitted: true, active: same.length, created: false };
    }
    if (same.length >= input.max) {
      if (entries.length !== stored.length) write(file, entries);
      const holder = [...same].sort((a, b) => seenOf(a) - seenOf(b))[0]!;
      return {
        admitted: false,
        active: same.length,
        holder,
        unknown:
          seenOf(holder) + ACTIVE_LEASE_SECONDS * 1000 <= input.now.getTime(),
      };
    }
    if (entries.length >= maxEntries)
      throw new Error("The project dispatch ledger is full.");
    const started = input.now.toISOString();
    entries.push({
      group,
      call,
      tool_call: toolCall,
      session,
      attempt: digest(input.attemptId),
      started_at: started,
      unknown_after: new Date(
        input.now.getTime() + ACTIVE_LEASE_SECONDS * 1000,
      ).toISOString(),
      ref: dispatchRef(input.sessionId),
      limit: input.limit,
      seen_at: started,
    });
    write(file, entries);
    return { admitted: true, active: same.length + 1, created: true };
  });
}

/**
 * How often a sign of life rewrites a session's leases. Against an hour's
 * expiry a minute is nothing, and parallel subagents firing many events a
 * second then take the lock about once a minute, not once per event.
 */
export const DISPATCH_RENEW_SECONDS = 60;

/** Whether a lease of this session was last seen long enough ago to renew. */
const due = (entries: DispatchLease[], session: string, now: Date) =>
  entries.some(
    (entry) =>
      entry.session === session &&
      seenOf(entry) + DISPATCH_RENEW_SECONDS * 1000 <= now.getTime(),
  );

/**
 * A sign of life of a session: its leases are renewed, so they don't expire
 * while it works. Read without the lock first, as the file is only ever
 * replaced whole: a session with nothing due takes no lock at all. Best
 * effort: a busy lock skips one renewal of many.
 */
export function renewDispatchSession(
  directory: string,
  sessionId: string,
  now: Date,
) {
  const file = fileOf(directory);
  if (!existsSync(file)) return 0;
  const session = digest(sessionId);
  try {
    if (!due(read(file), session, now)) return 0;
  } catch {
    // Unreadable without the lock: the locked read below says why.
  }
  return withFileLock(`${file}.lock`, BUSY, () => {
    const entries = read(file);
    if (!due(entries, session, now)) return 0;
    let renewed = 0;
    const at = now.toISOString();
    const next = entries.map((entry) => {
      if (entry.session !== session) return entry;
      renewed += 1;
      return {
        ...entry,
        seen_at: at,
        unknown_after: new Date(
          now.getTime() + ACTIVE_LEASE_SECONDS * 1000,
        ).toISOString(),
      };
    });
    write(file, next);
    return renewed;
  });
}

/** Release the slot on a matching tool outcome. */
function releaseDispatch(directory: string, callId: string, sessionId: string) {
  const toolCall = digest(callId);
  const session = digest(sessionId);
  return remove(
    directory,
    (entry) => entry.tool_call === toolCall && entry.session === session,
  );
}

/**
 * A dispatch's outcome gives its slot back. Never blocks (the call already
 * happened): a release that fails is said, and the slot stays counted
 * until the session stops, ends or expires.
 */
export function releaseDispatchOutcome(
  event: Record<string, unknown>,
  place: { cwd: string; env: Environment },
): string | null {
  if (event.tool_name !== "Agent" && event.tool_name !== "Task") return null;
  const callId = nonEmptyText(event.tool_use_id);
  const sessionId = nonEmptyText(event.session_id);
  if (!callId || !sessionId) return null;
  try {
    releaseDispatch(nodrailDirectory(place.cwd, place.env), callId, sessionId);
    return null;
  } catch (error) {
    return `Nodrail: this dispatch's grouped run limit slot couldn't be given back (${(error as Error).message}); it stays counted until session ${dispatchRef(sessionId)} stops or ends.\n`;
  }
}

/** Roll back only entries created by one admission attempt. */
export function rollbackDispatchAttempt(directory: string, attemptId: string) {
  const attempt = digest(attemptId);
  return remove(directory, (entry) => entry.attempt === attempt);
}

/** Roll back only claims made by this denied local admission. */
export function rollbackDeniedDispatch(
  place: { cwd: string; env: Environment },
  attempts: string[] | undefined,
  result?: HookResult,
) {
  if (!attempts?.length || (result && !result.stdout && result.exitCode === 0))
    return;
  try {
    const directory = nodrailDirectory(place.cwd, place.env);
    for (const attempt of attempts) rollbackDispatchAttempt(directory, attempt);
  } catch {
    // Unresolved claims stay counted until the session stops or ends.
  }
}

/**
 * A parent session's Stop or SessionEnd, or a person who confirmed it ended,
 * releases its dispatches: by its session id, or by the short ref refusals
 * and `nodrail dispatch list` show.
 */
export function releaseDispatchSession(directory: string, session: string) {
  if (DISPATCH_REF.test(session))
    return remove(directory, (entry) => entry.ref === session);
  const digested = digest(session);
  return remove(directory, (entry) => entry.session === digested);
}

/** The dispatch leases held now, oldest first, as `nodrail dispatch list` shows them. */
export function listDispatches(directory: string, now: Date) {
  const file = fileOf(directory);
  if (!existsSync(file)) return [];
  return read(file)
    .map((entry) => ({
      session: entry.ref ?? null,
      limit: entry.limit ?? null,
      started_at: entry.started_at,
      last_seen_at: new Date(seenOf(entry)).toISOString(),
      expires_at: new Date(
        seenOf(entry) + DISPATCH_EXPIRY_SECONDS * 1000,
      ).toISOString(),
      expired: expired(entry, now),
    }))
    .sort((a, b) => a.started_at.localeCompare(b.started_at));
}
