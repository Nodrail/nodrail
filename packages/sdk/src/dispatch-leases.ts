// In-flight synchronous Claude Agent dispatches for a local grouped run
// limit. A lease is released by PostToolUse/Failure or by its parent
// session's SessionEnd. There is deliberately no expiry: if completion is
// lost, freeing a live call on a timer would silently exceed the limit.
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

const entryShape = z
  .object({
    group: z.string().regex(/^[0-9a-f]{64}$/),
    call: z.string().regex(/^[0-9a-f]{64}$/),
    tool_call: z.string().regex(/^[0-9a-f]{64}$/),
    session: z.string().regex(/^[0-9a-f]{64}$/),
    attempt: z.string().regex(/^[0-9a-f]{64}$/),
    started_at: z.iso.datetime(),
    unknown_after: z.iso.datetime(),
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
  return withFileLock(`${file}.lock`, "The dispatch lease is busy", () => {
    const entries = read(file);
    const mine = entries.find((entry) => entry.call === call);
    const same = entries.filter((entry) => entry.group === group);
    if (mine) {
      if (mine.group !== group || mine.session !== session)
        throw new Error(
          "This dispatch id already holds a different group slot.",
        );
      return { admitted: true, active: same.length, created: false };
    }
    if (same.length >= input.max) {
      const holder = same[0]!;
      return {
        admitted: false,
        active: same.length,
        holder,
        unknown: Date.parse(holder.unknown_after) <= input.now.getTime(),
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
    });
    write(file, entries);
    return { admitted: true, active: same.length + 1, created: true };
  });
}

/** Release the slot on a matching tool outcome. */
function releaseDispatch(directory: string, callId: string, sessionId: string) {
  const file = fileOf(directory);
  if (!existsSync(file)) return 0;
  const toolCall = digest(callId);
  const session = digest(sessionId);
  return withFileLock(`${file}.lock`, "The dispatch lease is busy", () => {
    const entries = read(file);
    const kept = entries.filter(
      (entry) => entry.tool_call !== toolCall || entry.session !== session,
    );
    write(file, kept);
    return entries.length - kept.length;
  });
}

export function releaseDispatchOutcome(
  event: Record<string, unknown>,
  place: { cwd: string; env: Environment },
) {
  if (event.tool_name !== "Agent" && event.tool_name !== "Task") return;
  const callId = nonEmptyText(event.tool_use_id);
  const sessionId = nonEmptyText(event.session_id);
  if (!callId || !sessionId) return;
  try {
    releaseDispatch(nodrailDirectory(place.cwd, place.env), callId, sessionId);
  } catch {
    // A missed completion keeps the dispatch counted.
  }
}

/** Roll back only entries created by one admission attempt. */
export function rollbackDispatchAttempt(directory: string, attemptId: string) {
  const file = fileOf(directory);
  if (!existsSync(file)) return 0;
  const attempt = digest(attemptId);
  return withFileLock(`${file}.lock`, "The dispatch lease is busy", () => {
    const entries = read(file);
    const kept = entries.filter((entry) => entry.attempt !== attempt);
    write(file, kept);
    return entries.length - kept.length;
  });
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
    // Unresolved claims stay counted; a missed rollback never frees live work.
  }
}

/** A host-confirmed parent SessionEnd releases its own dispatches. */
export function releaseDispatchSession(directory: string, sessionId: string) {
  const file = fileOf(directory);
  if (!existsSync(file)) return 0;
  const session = digest(sessionId);
  return withFileLock(`${file}.lock`, "The dispatch lease is busy", () => {
    const entries = read(file);
    const kept = entries.filter((entry) => entry.session !== session);
    write(file, kept);
    return entries.length - kept.length;
  });
}
