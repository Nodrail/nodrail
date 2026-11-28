import "server-only";
import { z } from "zod";
import type { RunStopDto } from "@/contracts/v1/stops";

/** The stop columns as a run summary reads them, with the person's name. */
export const stopColumns = `r.stopped_at, r.stop_reason, r.stopped_by_guard,
  (SELECT u.display_name FROM nodrail.users u WHERE u.id = r.stopped_by) AS stopped_by_name`;

export const stopRow = {
  stopped_at: z.date().nullable(),
  stop_reason: z.string().nullable(),
  stopped_by_guard: z.string().nullable(),
  stopped_by_name: z.string().nullable(),
};

export type StopRow = {
  stopped_at: Date | null;
  stop_reason: string | null;
  stopped_by_guard: string | null;
  stopped_by_name: string | null;
};

/** A run's stop as the console and the API show it, or null when it runs. */
export function toStop(row: StopRow): RunStopDto | null {
  if (!row.stopped_at || row.stop_reason === null) return null;
  return {
    at: row.stopped_at.toISOString(),
    by: row.stopped_by_guard
      ? { kind: "guard", guard: row.stopped_by_guard }
      : { kind: "person", name: row.stopped_by_name ?? "A former teammate" },
    reason: row.stop_reason,
  };
}
