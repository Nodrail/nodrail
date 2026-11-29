import type { TelemetryBudgetStanding, TelemetryStanding } from "@nodrail/sdk";
import { z } from "zod";
import { sessionRef } from "./coordination";

// Telemetry budgets (M2): limits on what the agents' own usage telemetry
// measured, in US cents or tokens. The control plane counts them from the
// measured usage itself (effectiveUsage), never from reservations; the hook
// asks where they stand and denies further work once one is used up.

/**
 * One telemetry budget's standing, as `GET /api/v1/runtime/budgets/standing`
 * answers it. `used` is in the budget's unit (whole US cents, or tokens);
 * `lever` is set when the state is `lever`: starting a subagent on that model
 * is denied. `measuredThrough` is the newest usage counted.
 */
export type TelemetryBudgetStandingDto = TelemetryBudgetStanding & {
  /**
   * Who or what the standing counts, as the console shows it: a run's key,
   * a person's name, or null for the environment or a run with no usage yet.
   * The runtime answer never carries it.
   */
  scope?: string | null;
};

export type TelemetryStandingDto = TelemetryStanding;

/**
 * The standing query: the run key's hash (`run_ref`, as reports and
 * `runs.key_ref` name it; never the raw key, which can name a repository
 * and a branch, in a URL that access logs keep), the session's hash, and
 * the declared model of a subagent being started.
 */
export const telemetryStandingQuery = z
  .object({
    run_ref: z
      .string()
      .regex(/^[0-9a-f]{32}$/)
      .optional(),
    session: sessionRef.optional(),
    model: z
      .string()
      .regex(/^[A-Za-z0-9._:/@[\]-]{1,100}$/)
      .optional(),
  })
  .strict();
export type TelemetryStandingQuery = z.infer<typeof telemetryStandingQuery>;

/** What the console says a telemetry budget measures, and how far behind. */
export const TELEMETRY_BUDGET_NOTE =
  "Measured by the agents' own telemetry, about a minute behind. Once a budget is used up, further work is denied.";
