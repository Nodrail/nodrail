// What audit mode (`connect.enforce: watch`) records beside a call the
// policy would have denied, which went ahead because the hook only watches;
// and beside a call that went ahead while the control plane couldn't
// answer, past entries marked `unreachable: allow`.
import { z } from "zod";
import { runName } from "./policies.ts";

/**
 * Why a watched call would have been denied: a rule said so, a gate needed
 * something, a budget was used up, a loop guard held, or no rule matched.
 */
export const watchedReasons = [
  "rule",
  "gate",
  "budget",
  "guard",
  "unmatched",
] as const;
export type WatchedReason = (typeof watchedReasons)[number];

/**
 * The call's action is recorded as what happened (allowed, with its change
 * and reservations); this says what enforcement would have done: which
 * rule, gate, budget or guard, and why. A `run.*` type, so an older reader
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
    /** The rule, gate, budget or guard id that would have denied it. */
    rule: z.string().min(1).max(128).nullable(),
    reason: z.enum(watchedReasons),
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
