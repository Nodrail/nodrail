// What the hook does when the control plane can't answer, for a policy
// with an entry marked `unreachable: allow` (unreachable-entries.ts). A
// policy without one blocks every connected call it can't get answered, as
// it always has, and none of this is read or written.
//
// Two facts are kept in one small file under ~/.nodrail/reach, per control
// plane, which the setup guard keeps agents from writing:
// - the breaker: "unanswered until T", T at most BREAKER_MS ahead. Set by
//   one request that got no answer (a network error, a time-out, a 5xx);
//   while it holds, the hook doesn't ask, so a call isn't slowed by a
//   time-out each. One answer, or T passing, closes it.
// - when the control plane last said a run and its agent were neither
//   stopped nor paused. Stops and pauses can't be marked `allow`: without
//   an answer, a call goes ahead only within STOP_GRACE_MS of such an
//   answer, so a stop or pause given while the network is cut holds every
//   call once the grace is over. A stored time ahead of now, or older than
//   the grace, says nothing.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { PolicyDocument } from "./policies.ts";
import { usesUnreachable } from "./unreachable-entries.ts";

/** How long one unanswered request keeps the hook from asking again. */
export const BREAKER_MS = 10_000;
/** How long a run's last "neither stopped nor paused" answer stands in for one. */
export const STOP_GRACE_MS = 30_000;
/** A clear answer this recent isn't written again: one write per second at most. */
const REWRITE_MS = 1_000;

/** A request the control plane didn't answer: it was unreachable or failed. */
export class Unanswered extends Error {
  constructor(why: string) {
    super(`the control plane didn't answer (${why})`);
    this.name = "Unanswered";
  }
}

const stored = z.object({
  until: z.number().optional(),
  clear: z.record(z.string(), z.number()).default({}),
});
type Stored = z.infer<typeof stored>;

/** The hook's knowledge of one control plane being reachable. */
export type Reach = {
  /** The policy, whose entries say what goes ahead unanswered. */
  document: PolicyDocument;
  /** Whether the breaker holds: asking now is skipped, as unanswered. */
  open(): boolean;
  /** A request got no answer: the breaker opens. */
  unanswered(): void;
  /** A request was answered: the breaker closes. */
  answered(): void;
  /** The control plane said the run and agent `ref` names go ahead, or that they don't. */
  told(ref: string, clear: boolean): void;
  /** Whether it said `ref` goes ahead within the grace. */
  recentlyClear(ref: string): boolean;
};

/** The file for the control plane at `url`. */
export const reachFile = (home: string, url: string) =>
  join(
    home,
    ".nodrail",
    "reach",
    `${createHash("sha256").update(url).digest("hex").slice(0, 16)}.json`,
  );

/** The run and agent a stop or pause answer is about, hashed. */
export const reachRef = (run: string | undefined, agent: string) =>
  createHash("sha256")
    .update(`${run ?? ""}\n${agent}`)
    .digest("hex")
    .slice(0, 32);

function read(file: string): Stored {
  try {
    return stored.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return { clear: {} };
  }
}

/** Written whole, or not at all: a reader never sees half a file. */
function write(file: string, value: Stored) {
  try {
    mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}`;
    writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
    renameSync(temporary, file);
  } catch {
    // Unkept, the next call asks the control plane and finds out again.
  }
}

/** Only what can still say something: answers within the grace. */
function current(clear: Stored["clear"], now: number) {
  return Object.fromEntries(
    Object.entries(clear).filter(
      ([, at]) => at <= now && now - at <= STOP_GRACE_MS,
    ),
  );
}

/** Whether the breaker in `file` holds at `at`: never past BREAKER_MS ahead. */
function holds(file: string, at: number) {
  const { until } = read(file);
  return until !== undefined && until > at && until - at <= BREAKER_MS;
}

/**
 * Whether the breaker for the control plane at `url` holds. Only a policy
 * with an entry marked `unreachable: allow` ever opens it, so the policy
 * fetch, which comes before the policy is read, skips asking only then.
 */
export const breakerHolds = (home: string, url: string, at = Date.now()) =>
  holds(reachFile(home, url), at);

/**
 * The reach of a connected policy that has an entry marked `unreachable:
 * allow`; null for any other, which blocks every call it can't get
 * answered.
 */
export function reachOf(
  document: PolicyDocument,
  where: { home: string; url: string } | null,
  now: () => number = Date.now,
): Reach | null {
  if (!where || !usesUnreachable(document)) return null;
  const file = reachFile(where.home, where.url);
  return {
    document,
    open: () => holds(file, now()),
    unanswered() {
      const at = now();
      const known = read(file);
      write(file, { until: at + BREAKER_MS, clear: current(known.clear, at) });
    },
    answered() {
      const known = read(file);
      if (known.until === undefined) return;
      write(file, { clear: current(known.clear, now()) });
    },
    told(ref, clear) {
      const at = now();
      const known = read(file);
      const was = known.clear[ref];
      if (clear && was !== undefined && was <= at && at - was < REWRITE_MS)
        return;
      if (!clear && was === undefined) return;
      const rest = current(known.clear, at);
      delete rest[ref];
      write(file, {
        ...(known.until === undefined ? {} : { until: known.until }),
        clear: clear ? { ...rest, [ref]: at } : rest,
      });
    },
    recentlyClear(ref) {
      const at = read(file).clear[ref];
      const time = now();
      return at !== undefined && at <= time && time - at <= STOP_GRACE_MS;
    },
  };
}

/**
 * Sends a request the breaker allows: a network error, a time-out or a 5xx
 * throws Unanswered and opens the breaker; any other answer closes it.
 * Without a reach (a policy with nothing marked `allow`) it only says
 * which failures were unanswered.
 */
export async function ask(
  reach: Reach | null,
  send: () => Promise<Response>,
): Promise<Response> {
  if (reach?.open()) throw new Unanswered("it was unreachable moments ago");
  let response: Response;
  try {
    response = await send();
  } catch (error) {
    reach?.unanswered();
    throw new Unanswered((error as Error).name || "network error");
  }
  if (response.status >= 500) {
    reach?.unanswered();
    throw new Unanswered(`HTTP ${response.status}`);
  }
  reach?.answered();
  return response;
}

/** Why a connected call is blocked when the control plane can't answer. */
export const unansweredReasons = {
  /** Its run's stop and pause can't be confirmed recently enough. */
  unconfirmed:
    "Nodrail: the control plane can't be reached, and whether this run is stopped or its agent paused wasn't confirmed in the last 30 seconds, so this connected call is blocked. Restore connectivity to the control plane.",
  /** A run limit that doesn't go ahead without the control plane. */
  runLimit: (id: string) =>
    `Nodrail: the control plane can't be reached, and run limit ${id} can't be counted without it (it doesn't say unreachable: allow), so this connected call is blocked. Restore connectivity to the control plane.`,
};
