import { z } from "zod";
import { insightsQuery } from "@/contracts/v1/public-api";
import {
  actionsLifecycleInput,
  runtimeLifecycleInput,
} from "@/contracts/v1/job-lifecycle";
import {
  attemptInputRead,
  jobOutcomes,
  jobRunners,
  jobTriggers,
  outcomeBases,
} from "@/contracts/v1/job-runs";
import { operation } from "./operation";

// J3: a declared job's attempts starting and ending, from a connected host
// or the job's own GitHub Actions workflow, and how many ended how.

const recorded = z.object({ recorded: z.literal(true) });
const at = z.iso.datetime();

/** How a run stands; a declared job's run stands as its newest attempt. */
export const runStatus = z
  .enum(["held", "running", "idle", ...jobOutcomes])
  .describe(
    "held: a gate or budget holds its latest action; running: a step or a job attempt runs; idle; or, for a declared job's run, how its newest attempt ended (unknown: left running past its deadline)",
  );

/** The declared job a run is, with its newest attempts (snake_case, as read). */
export const runJob = z
  .object({
    name: z.string(),
    trigger: z.enum(jobTriggers),
    outcome: z.enum(jobOutcomes).nullable().describe("Null while it runs"),
    attempts: z.array(
      z.object({
        invocation: z.string(),
        attempt: z.number().int(),
        trigger: z.enum(jobTriggers),
        runner: z.enum(jobRunners),
        started_at: at.nullable(),
        finished_at: at.nullable(),
        outcome: z.enum(jobOutcomes).nullable(),
        exit_code: z.number().int().nullable(),
        outcome_basis: z
          .enum(outcomeBases)
          .nullable()
          .describe(
            "runner: the host's nodrail job run; github: GitHub's result for the job that ran the agent; hint: that job's own report, kept as it agrees with GitHub's result",
          ),
        inputs: z
          .array(attemptInputRead)
          .describe(
            "What the attempt's inputs read (saved queries in its brief): each one's query, where it read, how many steps, and the steps shown with their run here when known. Ids only",
          ),
        github: z
          .object({
            repository: z.string(),
            run_id: z.string(),
            run_attempt: z.number().int(),
            url: z.string(),
          })
          .nullable(),
      }),
    ),
  })
  .nullable()
  .describe("The declared job the run is; null for other runs");

/** One run as GET /runs lists it; other fields as the console shows them. */
export const runSummary = z
  .object({
    id: z.uuid(),
    key: z.string(),
    keys: z.record(z.string(), z.string()),
    agent_key: z.string().nullable(),
    created_at: at,
    last_activity_at: at,
    steps: z.number().int(),
    actions: z.number().int(),
    held: z.number().int(),
    status: runStatus,
    job: runJob,
  })
  .catchall(z.unknown());

/** What a workflow's event is refused for, besides evidence's own token refusals. */
const refusals = {
  "403":
    "runs-not-accepted: no verifier for the workflow may send job runs; workflow-mismatch: the token's workflow isn't nodrail-job-<job>.yml; and evidence's verifier refusals",
  "409":
    "run-mismatch: the attempt is kept with another GitHub run or another end; token-replayed",
  "422": "invalid-input: not the shape, or a time too far from now",
};

const counts = z.object(
  Object.fromEntries(jobOutcomes.map((outcome) => [outcome, z.number().int()])),
);

export const jobRunOperations = [
  operation(
    "post",
    "/runtime/runs/lifecycle",
    "Record a job attempt starting or ending (run.lifecycle)",
    {
      auth: { runtime: "actions:submit" },
      body: runtimeLifecycleInput,
      result: recorded,
      errors: {
        "409":
          "IDEMPOTENCY_CONFLICT: the attempt is kept with another job, trigger, runner or end",
      },
    },
  ),
  operation(
    "post",
    "/runs/lifecycle",
    "Record a job attempt starting or ending, from the job's own workflow",
    {
      auth: "github",
      body: actionsLifecycleInput,
      result: recorded,
      errors: refusals,
    },
  ),
  operation(
    "get",
    "/insights/jobs",
    "Read each declared job's attempts in a window, by how they ended",
    {
      auth: { management: "read" },
      query: insightsQuery,
      result: z.object({
        days: z.number().int(),
        jobs: z.array(
          z.object({
            job: z.string(),
            attempts: z.number().int(),
            running: z
              .number()
              .int()
              .describe("Started, not ended, before its deadline"),
            outcomes: counts.describe(
              "unknown: left running past its deadline, its runner killed",
            ),
          }),
        ),
      }),
    },
  ),
];
