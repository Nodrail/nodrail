import { telemetryAcross, telemetryStates } from "@nodrail/sdk";
import { z } from "zod";
import { environmentQuery } from "@/contracts/v1/public-api";
import { estimatedUsd, runUsage, unpricedTokens } from "./m1-telemetry";
import { prOutcome } from "./m3-outcomes";
import { runStop } from "./m4-stops";
import { runActivity, runConflict as conflict } from "./m5-coordination";
import { runJob, runStatus } from "./j3-job-runs";
import { operation } from "./operation";

// M6, one console: the overview's dashboard and a run's whole page, read
// only. Reads answer in snake_case, as the whole personal API does (wire.ts).

const read = { management: "read" } as const;
const usd = z.string().describe("USD as a decimal string").nullable();
const at = z.iso.datetime();

const named = {
  run: z
    .string()
    .describe(
      "The run's key when it names a branch or a set run, else its digest (a key made of a session id is never shown)",
    ),
  run_id: z.uuid().nullable(),
};

const counted = (item: z.ZodType) =>
  z.object({
    total: z.number().int().describe("How many there are"),
    runs: z.array(item).describe("The first of them, the newest first"),
  });

const dashboard = z.object({
  spend_today: z
    .object({
      since: at.describe("Midnight UTC"),
      cost_usd: usd,
      estimated_cost_usd: estimatedUsd,
      unpriced_tokens: unpricedTokens,
      tokens: runUsage.shape.tokens,
      measured_through: at.nullable(),
    })
    .describe(
      "Measured spend since midnight UTC. A point counts whole on the day its window ends, as GET /insights/spend counts it",
    ),
  cost_per_surviving_pr: z.object({
    range: z.literal("30d"),
    cost_usd: usd,
    merged: z.number().int(),
    surviving: z.number().int(),
  }),
  active_runs: z.object({
    total: z.number().int().describe("Every run with a live session now"),
    idle: z
      .number()
      .int()
      .describe("Of those, the runs whose every live session is idle"),
  }),
  stuck_runs: counted(
    z.object({
      ...named,
      reasons: z
        .array(z.enum(["idle", "guard"]))
        .describe(
          "idle: every live session idle; guard: a loop guard denied a call in the last hour",
        ),
      guard: z.string().nullable(),
      since: at.nullable(),
    }),
  ),
  stopped_runs: counted(z.object({ ...named, stop: runStop })),
  conflicts: z.array(conflict),
});

/** A telemetry budget's standing, as the console reads it for one run. */
const budgetStanding = z.object({
  id: z.string(),
  name: z.string(),
  unit: z.enum(["usd_cents", "tokens"]),
  used: z.number().int(),
  limit: z.number().int(),
  state: z.enum(telemetryStates),
  window: z.object({
    per: z.enum(["run", "day"]),
    across: z.enum(telemetryAcross),
    ends_at: at.nullable(),
  }),
  measured_through: at.nullable(),
  lever: z.object({ model: z.string(), at_percent: z.number() }).optional(),
});

const runOverview = z
  .object({
    id: z.uuid(),
    key: z.string(),
    status: runStatus,
    job: runJob,
    usage: runUsage.nullable(),
    stop: runStop.nullable(),
    active: runActivity.nullable(),
    outcome: prOutcome.nullable(),
    budgets: z
      .array(budgetStanding)
      .describe(
        "The live version's telemetry budgets as they count this run; empty for a person who sees only their own usage",
      ),
    guards: z.array(
      z.object({
        id: z.string().describe("The loop guard's id as its file declares it"),
        kind: z.enum(["denied", "stopped"]),
        at,
      }),
    ),
    overlaps: z
      .array(conflict)
      .describe("Other runs that touched the same paths; this run first"),
  })
  .catchall(z.unknown())
  .describe(
    "The run's summary, as GET /runs lists it, and the rest of its page",
  );

export const dashboardOperations = [
  operation(
    "get",
    "/overview/dashboard",
    "Read spend today, cost per surviving PR, active, stuck and stopped runs, and conflicts",
    { auth: read, query: environmentQuery, result: dashboard },
  ),
  operation(
    "get",
    "/runs/{id}/overview",
    "Read a run's page: usage, budgets, loop guards, stop, live sessions, overlaps and PR outcome",
    { auth: read, query: environmentQuery, result: runOverview },
  ),
];
