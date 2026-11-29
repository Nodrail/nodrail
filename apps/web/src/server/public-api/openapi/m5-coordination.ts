import { z } from "zod";
import {
  activeRunsQuery,
  environmentSettingsBody,
  touchesBody,
  touchesReply,
} from "@/contracts/v1/coordination";
import { noInput } from "@/contracts/v1/management";
import { operation } from "./operation";

// M5, coordinating parallel agents: active runs, run limits, path locks.
// Reads answer in snake_case, as the whole personal API does (wire.ts).

export const runActivity = z.object({
  sessions: z.number().int(),
  last_call_at: z.iso.datetime().nullable(),
  idle: z
    .boolean()
    .describe(
      "Every live session kept beating with no tool call past the environment's idle threshold",
    ),
  lease_expires_at: z.iso.datetime(),
});

/** Two runs that touched the same paths, as `RunConflictDto`. */
export const runConflict = z.object({
  runs: z.tuple([z.string(), z.string()]),
  paths: z
    .number()
    .int()
    .describe(
      "Paths both runs touched in the same repository, counted by digest",
    ),
});

const activeRuns = z.object({
  runs: z.array(
    z.object({
      run: z
        .string()
        .describe(
          "The run's key when a connected run has one that names a branch or a set run, else its digest (a key made of a session id is never shown)",
        ),
      run_id: z.uuid().nullable(),
      project: z.string().nullable(),
      person: z.string().nullable(),
      activity: runActivity,
      overlaps: z.number().int(),
    }),
  ),
  conflicts: z.array(runConflict),
  merge_order: z
    .array(z.string())
    .describe("Fewest overlaps first, then the oldest start"),
});

const environmentSettings = z.object({
  environment: z.string(),
  idle_after_seconds: z.number().int(),
});

export const coordinationOperations = [
  operation(
    "post",
    "/runtime/touches",
    "Report the repository paths a call changes, as sha256 digests, and take the path locks it needs",
    {
      auth: { runtime: "decisions:write" },
      body: touchesBody,
      result: touchesReply,
    },
  ),
  operation(
    "post",
    "/runtime/touches/release",
    "Take back what a call that never changed its paths reported: its touches, and the path locks it took",
    {
      auth: { runtime: "decisions:write" },
      body: touchesBody,
      result: z.object({ released: z.literal(true) }),
    },
  ),
  operation(
    "get",
    "/runs/active",
    "List the runs active now, their conflicts and a merge order",
    {
      auth: { management: "read" },
      query: activeRunsQuery,
      result: activeRuns,
    },
  ),
  operation("get", "/environments/{slug}", "Read an environment's settings", {
    auth: { management: "read" },
    query: noInput,
    result: environmentSettings,
  }),
  operation(
    "patch",
    "/environments/{slug}",
    "Change when a live session counts as idle",
    {
      auth: { management: "workspace:settings" },
      query: noInput,
      body: environmentSettingsBody,
      result: environmentSettings,
    },
  ),
];
