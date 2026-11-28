import { z } from "zod";

/**
 * A run's stop (M4): while it is set, every call in the run is denied until
 * a person resumes it. A person stops a run from the console or the
 * management API; a loop guard with `then: stop_run` stops it from the host.
 */
export type RunStopDto = {
  at: string;
  by: { kind: "person"; name: string } | { kind: "guard"; guard: string };
  reason: string;
};

/** A stop's reason: one line a person reads, at most 500 characters. */
export const stopReason = z
  .string()
  .transform((text) => text.replace(/\s+/g, " ").trim())
  .pipe(z.string().min(1).max(500));

/** `PATCH /api/v1/runs/{id}/stop`. */
export const runStopBody = z.strictObject({ reason: stopReason });

/** `PATCH /api/v1/runs/{id}/resume`. */
export const runResumeBody = z.strictObject({});

/**
 * `POST /api/v1/runtime/runs/stop`: a loop guard stopped a run on the host.
 * `run` is the raw run key; `reason` is the guard's own words, never a
 * call's input.
 */
export const runtimeRunStopBody = z.strictObject({
  run: z.string().min(1).max(200),
  guard: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/),
  reason: stopReason,
});

/** What the access check answers for a stopped run, as the hook reads it. */
export type RunStoppedDto = {
  at: string;
  reason: string;
  by: "person" | "guard";
  guard?: string;
};
