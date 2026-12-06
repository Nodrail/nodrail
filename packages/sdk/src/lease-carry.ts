// The leases an earlier nodrail kept, before one store held them all:
// a file per key value (`leases/key-<digest>.json`) and the dispatch leases
// (`dispatch-leases.json`). Carried into the store once, under its lock,
// then deleted, so an update never frees a place still held.
import { createHash } from "node:crypto";
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const ref32 = z.string().regex(/^[0-9a-f]{32}$/);

const keyFile = z.object({
  key: z.string(),
  holders: z.array(
    z.object({
      session: ref32,
      run: z.string().min(1).max(200),
      seen: z.iso.datetime(),
    }),
  ),
});

const dispatchFile = z.object({
  entries: z.array(
    z.object({
      group: hex64,
      tool_call: hex64,
      session: hex64,
      attempt: hex64.optional(),
      started_at: z.iso.datetime(),
      limit: z.string().min(1).max(63).optional(),
      seen_at: z.iso.datetime().optional(),
    }),
  ),
});

/** A lease as the store keeps it. */
export type CarriedLease = {
  limit: string;
  value: string;
  session: string;
  run: string;
  call?: string;
  attempt?: string;
  started_at: string;
  seen_at: string;
};

/** A limit counted per key here, so a key value's file names its limits. */
export type KeyLimitOf = { id: string; key: string };

const digest = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");

const keysFolder = (directory: string) => join(directory, "leases");
const dispatchesFile = (directory: string) =>
  join(directory, "dispatch-leases.json");

/**
 * The digest an earlier nodrail grouped a dispatch by, so a dispatch it
 * counted still fills the same place until it ends or runs out.
 */
export const legacyGroup = (
  limit: string,
  field: string,
  value: string | number | boolean,
) => digest(JSON.stringify([limit, field, value]));

/** Whether an earlier nodrail's leases are still waiting to be carried over. */
export const leasesToCarry = (directory: string) =>
  existsSync(dispatchesFile(directory)) || keyFiles(directory).length > 0;

/** An earlier nodrail's key lease files; their lock files are left alone. */
function keyFiles(directory: string) {
  try {
    return readdirSync(keysFolder(directory)).filter(
      (name) => name.startsWith("key-") && name.endsWith(".json"),
    );
  } catch {
    return [];
  }
}

/** A file's JSON as `shape` reads it, or null: one unreadable holds nothing. */
function parsed<T>(file: string, shape: z.ZodType<T>): T | null {
  try {
    const result = shape.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

function carryDispatches(directory: string): CarriedLease[] {
  const file = dispatchesFile(directory);
  if (!existsSync(file)) return [];
  const leases = (parsed(file, dispatchFile)?.entries ?? []).flatMap(
    (entry) => {
      if (!entry.limit) return [];
      const session = entry.session.slice(0, 32);
      return [
        {
          limit: entry.limit,
          value: entry.group,
          session,
          // Never named: a run as an earlier nodrail didn't record one.
          run: `session:${session}`,
          call: entry.tool_call,
          ...(entry.attempt ? { attempt: entry.attempt } : {}),
          started_at: entry.started_at,
          seen_at: entry.seen_at ?? entry.started_at,
        },
      ];
    },
  );
  // Its lock file is an earlier nodrail's to take and give back: left alone.
  rmSync(file, { force: true });
  return leases;
}

function carryKeys(directory: string, limits: readonly KeyLimitOf[]) {
  const folder = keysFolder(directory);
  const leases: CarriedLease[] = [];
  for (const name of keyFiles(directory)) {
    const file = join(folder, name);
    const lease = parsed(file, keyFile);
    const split = lease ? lease.key.indexOf("=") : -1;
    if (lease && split > 0) {
      const key = lease.key.slice(0, split);
      const value = digest(lease.key.slice(split + 1));
      const first = Math.min(...lease.holders.map((h) => Date.parse(h.seen)));
      lease.holders.forEach((holder, index) => {
        // Kept in their order: the first held the value first.
        const started_at = new Date(first + index).toISOString();
        for (const limit of limits)
          if (limit.key === key)
            leases.push({
              limit: limit.id,
              value,
              session: holder.session,
              run: holder.run,
              started_at,
              seen_at: holder.seen,
            });
      });
    }
    rmSync(file, { force: true });
  }
  try {
    rmdirSync(folder);
  } catch {
    // Something else is in it, such as a lock file: left as it is.
  }
  return leases;
}

/**
 * The leases an earlier nodrail kept, removed from where it kept them.
 * Key leases need the limits per key to know whose they are: without them
 * (`keyLimits` left out) they wait for a call that names them.
 */
export function carryOver(
  directory: string,
  keyLimits?: readonly KeyLimitOf[],
): CarriedLease[] {
  return [
    ...carryDispatches(directory),
    ...(keyLimits ? carryKeys(directory, keyLimits) : []),
  ];
}
