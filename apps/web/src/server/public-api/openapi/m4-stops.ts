import { z } from "zod";
import { environmentQuery } from "@/contracts/v1/public-api";
import {
  runResumeBody,
  runStopBody,
  runtimeRunStopBody,
} from "@/contracts/v1/stops";
import { operation } from "./operation";

// M4: stopping and resuming a run, by a person and by a host's loop guard.

/** `RunStopDto`, as the API answers it. */
export const runStop = z.object({
  at: z.string(),
  by: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("person"), name: z.string() }),
    z.object({ kind: z.literal("guard"), guard: z.string() }),
  ]),
  reason: z.string(),
});

const agents = { management: "agents:manage" } as const;

export const m4StopsOperations = [
  operation(
    "patch",
    "/runs/{id}/stop",
    "Stop a run: every call in it is denied until a person resumes it",
    {
      auth: agents,
      query: environmentQuery,
      body: runStopBody,
      result: runStop,
    },
  ),
  operation(
    "patch",
    "/runs/{id}/resume",
    "Resume a stopped run, so the rules decide its calls again",
    { auth: agents, query: environmentQuery, body: runResumeBody },
  ),
  operation(
    "post",
    "/runtime/runs/stop",
    "Report that a loop guard with then: stop_run stopped a run on the host",
    {
      auth: { runtime: "decisions:write" },
      body: runtimeRunStopBody,
      result: z.object({ stopped: z.literal(true), changed: z.boolean() }),
    },
  ),
];
