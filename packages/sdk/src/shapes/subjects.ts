// What evidence is about, and how a requirement reads its history. Engine
// level 10 adds `key.<name>`, one value of a declared key, and a
// requirement's `max_age` and `count`.
import { z } from "zod";

/** `key.<name>`: a subject that is one value of a declared key. */
export const KEY_SUBJECT = /^key\.[a-z][a-z0-9_]{0,31}$/;

/** An evidence declaration's subject: `revision`, `none` or `key.<name>`. */
export const evidenceSubject = z
  .union([z.enum(["revision", "none"]), z.string().regex(KEY_SUBJECT)])
  .default("none");

/** A requirement's subject and history: which results, how recent, how many. */
export const requirementHistory = {
  /** `revision`, or `key.<name>`: this run's value of the key. */
  subject: z
    .union([z.literal("revision"), z.string().regex(KEY_SUBJECT)])
    .optional(),
  /** Only results this recent count: `30m`, `1h`, `7d`. */
  max_age: z
    .string()
    .regex(/^([1-9]\d{0,3})([mhd])$/)
    .optional(),
  /** At least this many passing results about the subject. */
  count: z.number().int().min(1).max(20).optional(),
};

/** A compiled evidence need's history fields, as the requirement wrote them. */
export const historyOf = (need: {
  subject?: unknown;
  count?: unknown;
  max_age?: unknown;
}) => ({
  subject: (typeof need.subject === "string" ? need.subject : "revision") as
    "revision" | `key.${string}`,
  ...(typeof need.count === "number" ? { count: need.count } : {}),
  ...(typeof need.max_age === "string" ? { max_age: need.max_age } : {}),
});
