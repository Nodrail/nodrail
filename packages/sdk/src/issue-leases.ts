// A run limit per issue without a control plane: the live sessions of an
// issue on this machine, kept as a lease file per issue in the Nodrail
// directory (the shared git folder, so every worktree of the repository
// sees the same leases; never committed). Each sign of life of a session
// renews its lease; one quiet for ACTIVE_LEASE_SECONDS has let go, and a
// session whose run was stopped (`nodrail stop`) has too. Changed under a
// lock file and written whole (temporary file, then rename), so a reader
// never sees half a lease.
import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ACTIVE_LEASE_SECONDS } from "./coordination-rules.ts";
import { withFileLock } from "./ledger.ts";

/** One live session of an issue: its session's hash, its run, when it was last seen and until when it holds. */
const holderShape = z
  .object({
    session: z.string().min(1).max(64),
    run: z.string().min(1).max(200),
    seen: z.iso.datetime(),
    expires: z.iso.datetime(),
  })
  .strict();
export type IssueLeaseHolder = z.infer<typeof holderShape>;

const leaseShape = z
  .object({
    issue: z.string(),
    holders: z.array(holderShape).max(2000),
  })
  .strict();

/** What a limit per issue counts: its id, how many sessions it lets in, and whether it only warns. */
export type IssueLimit = { id: string; max: number; mode?: "warn" };

/** A limit the issue's live sessions fill: how many, and the one named, the oldest. */
export type FullIssueLimit = {
  limit: IssueLimit;
  active: number;
  holder: IssueLeaseHolder;
};

const folderOf = (directory: string) => join(directory, "leases");

const PREFIX = "issue-";

/** The issue's lease file: named by a digest, so any key is a safe name. */
export const issueLeaseFile = (directory: string, issue: string) =>
  join(
    folderOf(directory),
    `${PREFIX}${createHash("sha256").update(issue).digest("hex").slice(0, 16)}.json`,
  );

/** The holders a lease file keeps, or none when it is missing or unreadable. */
function readHolders(file: string): IssueLeaseHolder[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  try {
    const parsed = leaseShape.safeParse(JSON.parse(text));
    // A lease nobody can read holds nothing: the next writer replaces it.
    return parsed.success ? parsed.data.holders : [];
  } catch {
    return [];
  }
}

/** The issue a lease file is for, as it says. */
function issueIn(file: string) {
  try {
    const parsed = leaseShape.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return parsed.success ? parsed.data.issue : null;
  } catch {
    return null;
  }
}

/** Writes the holders whole, or removes the file once none is left. */
function writeHolders(
  file: string,
  issue: string,
  holders: IssueLeaseHolder[],
) {
  if (!holders.length) {
    rmSync(file, { force: true });
    return;
  }
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify({ issue, holders }), {
      flag: "wx",
      mode: 0o600,
    });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

const LEASE_MS = ACTIVE_LEASE_SECONDS * 1000;

/**
 * Whether a lease still holds now: it ends after now, and no more than two
 * leases from now (one, with a lease's worth of slack for clocks that
 * disagree). A lease that ends further ahead was written by a clock far
 * ahead of this one, or this one went back; either way it holds nothing,
 * so no clock can keep an issue held for good.
 */
function current(holder: IssueLeaseHolder, now: Date) {
  const left = Date.parse(holder.expires) - now.getTime();
  return left > 0 && left <= 2 * LEASE_MS;
}

/** Changes a lease file under its lock. */
function changing<T>(file: string, work: () => T) {
  return withFileLock(`${file}.lock`, "The issue's lease is busy", work);
}

/**
 * Takes or renews this session's lease on the issue, under every limit per
 * issue the policy has. A session among the first `max` live ones holds
 * its place; a new one takes one when no limit that denies is full (one
 * that only warns doesn't keep it out: it goes ahead, and counts). Those
 * that let go (expired, or `stopped`) are dropped. The limits that are
 * full for this session, each with the oldest other live session named.
 */
export function leaseIssue(
  directory: string,
  input: {
    issue: string;
    session: string;
    run: string;
    limits: readonly IssueLimit[];
    now: Date;
    /** Whether a holder's run was stopped: it has let go. */
    stopped?: (run: string) => boolean;
  },
): FullIssueLimit[] {
  const { issue, session, run, limits, now } = input;
  mkdirSync(folderOf(directory), { recursive: true, mode: 0o700 });
  const file = issueLeaseFile(directory, issue);
  return changing(file, () => {
    // Its own lease that ran out keeps no place either: it queues again.
    const live = readHolders(file).filter(
      (holder) =>
        current(holder, now) &&
        (holder.session === session || !input.stopped?.(holder.run)),
    );
    const at = live.findIndex((holder) => holder.session === session);
    const ahead = at < 0 ? live : live.slice(0, at);
    const full = limits.flatMap((limit) =>
      ahead.length >= limit.max
        ? [{ limit, active: ahead.length, holder: ahead[0]! }]
        : [],
    );
    const refused = full.some(({ limit }) => limit.mode !== "warn");
    const mine: IssueLeaseHolder = {
      session,
      run,
      seen: now.toISOString(),
      expires: new Date(now.getTime() + LEASE_MS).toISOString(),
    };
    // A refused session that held a place before (it was quiet too long, or
    // the policy lowered the limit) gives it up: it does no work.
    const holders =
      at >= 0
        ? refused
          ? live.filter((_, index) => index !== at)
          : live.map((holder, index) => (index === at ? mine : holder))
        : refused
          ? live
          : [...live, mine];
    writeHolders(file, issue, holders);
    return full;
  });
}

/**
 * Gives back every lease this session holds, as it ends, or, with
 * `except`, every one but the issue it works on now (its run moved to
 * another issue, or has none): the issue is free at once for the next
 * session, not when the lease runs out. A file is locked only when it
 * names the session.
 */
export function releaseIssueLeases(
  directory: string,
  session: string,
  except: string | null = null,
) {
  const folder = folderOf(directory);
  const kept = except === null ? null : issueLeaseFile(directory, except);
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(PREFIX) || !name.endsWith(".json")) continue;
    const file = join(folder, name);
    if (file === kept) continue;
    const holds = (holders: IssueLeaseHolder[]) =>
      holders.some((holder) => holder.session === session);
    if (!holds(readHolders(file))) continue;
    changing(file, () => {
      const holders = readHolders(file);
      if (!holds(holders)) return;
      writeHolders(
        file,
        issueIn(file) ?? "",
        holders.filter((holder) => holder.session !== session),
      );
    });
  }
}
