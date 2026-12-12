// What audit mode (`connect.enforce: watch`) records beside a call the
// policy would have denied, which went ahead because the hook only watches;
// and beside a call that went ahead while the control plane couldn't
// answer, past entries marked `unreachable: allow`.
import { z } from "zod";
import { refused } from "./hook-answer.ts";
import type { HostDenial } from "./host-denial.ts";
import type { Judged, LocalHookOptions } from "./local-hook.ts";
import { runName } from "./policies.ts";

/**
 * Why a watched call would have been denied: a rule said so, a gate needed
 * something, a budget was used up, a loop guard held, no rule matched, a run
 * limit was full (or couldn't count it), or a path lock was held (or
 * couldn't be asked for).
 */
export const watchedReasons = [
  "rule",
  "gate",
  "budget",
  "guard",
  "unmatched",
  "limit",
  "path_lock",
] as const;
export type WatchedReason = (typeof watchedReasons)[number];

/** A denial the rules didn't make, which watching lets by and records. */
export type WatchedDenial = {
  reason: Extract<WatchedReason, "limit" | "path_lock">;
  /** What enforcement would have told the agent. */
  refusal: string;
  denial?: HostDenial;
};

/** Whether the call goes ahead: allowed, or covered by no rule where those are allowed. */
export const wentAhead = (
  outcome: string | undefined,
  unmatched: LocalHookOptions["unmatched"],
) => outcome === "allow" || (outcome === "none" && unmatched === "allow");

/**
 * The limit or lock a watched call goes ahead past, when that is what
 * enforcement would have answered: a run limit is asked before the rules, a
 * path lock only once they allow the call.
 */
export function watchedPast(
  { action, decision }: Pick<Judged, "action" | "decision">,
  options: LocalHookOptions,
): WatchedDenial | null {
  const past = options.watch ? options.watchedDenial : undefined;
  if (!past || !action) return null;
  return past.reason === "limit" ||
    wentAhead(decision?.outcome, options.unmatched)
    ? past
    : null;
}

/** A judged call as it is reported: past a limit or a lock, as enforcement would have refused it. */
export function asEnforced(judged: Judged, options: LocalHookOptions): Judged {
  const past = watchedPast(judged, options);
  return past ? refused(past.refusal, judged.action, past.denial) : judged;
}

/** Most characters a watched call's name keeps. */
export const MAX_WATCHED_CALL = 300;

/**
 * The call's action is recorded as what happened (allowed, with its change
 * and reservations); this says what enforcement would have done: which
 * rule, gate, budget, guard, limit or lock, and why. A `run.*` type, so an older reader
 * reads past it, and a record only: no decision reads it.
 */
export const runWatchedEvent = z
  .object({
    type: z.literal("run.watched"),
    step: z.string().min(1).max(200).nullable(),
    agent: runName,
    at: z.iso.datetime({ offset: true }),
    /** `host:<the host's id for the call>`, as the action's. */
    key: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,31}:[\x21-\x7e]{1,200}$/)
      .optional(),
    tool: z.string().min(1).max(64),
    operation: z.string().min(1).max(128),
    /** What enforcement would have said: `deny`, or `none` (no rule matched). */
    outcome: z.enum(["deny", "none"]),
    /** The rule, gate, budget, guard, run limit or path lock id that would have denied it. */
    rule: z.string().min(1).max(128).nullable(),
    reason: z.enum(watchedReasons),
    /**
     * Which call it was, as far as a rule would match it (watched-call.ts):
     * never an argument's value. Stays on this machine. Missing in older
     * records, and when the tool and operation say it all.
     */
    call: z.string().min(1).max(MAX_WATCHED_CALL).optional(),
  })
  .strict();

/**
 * A call that went ahead while the control plane couldn't answer, before
 * its action: the entries marked `unreachable: allow` it went past, none
 * when only its run's stop and pause went unconfirmed (within the grace).
 * A `run.*` type, so an older reader reads past it, and a record only.
 */
export const runUnreachableEvent = z
  .object({
    type: z.literal("run.unreachable"),
    step: z.string().min(1).max(200).nullable(),
    agent: runName,
    at: z.iso.datetime({ offset: true }),
    key: runWatchedEvent.shape.key,
    tool: z.string().min(1).max(64),
    operation: z.string().min(1).max(128),
    entries: z.array(z.string().min(1).max(128)).max(200),
  })
  .strict();
