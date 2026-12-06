import { z } from "zod";
import * as input from "@/contracts/v1/public-api";
import { updateVerifierInput } from "@/contracts/v1/evidence";
import {
  OUTCOME_BREAKDOWNS,
  OUTCOME_RANGES,
  prOutcomeInput,
} from "@/contracts/v1/outcomes";
import { keyBreakdown } from "@/contracts/v1/keys";
import { operation } from "./operation";

/** M3: PR outcomes in from CI, and cost per merged and surviving PR out. */

const read = { management: "read" } as const;
const write = { management: "rules:write" } as const;
const usd = z.string().describe("USD as a decimal string").nullable();

/** The API answers in snake_case (wire.ts). */
export const prOutcome = z.object({
  repository: z.string(),
  pr_number: z.number().int(),
  head_branch: z.string(),
  keys: z
    .record(z.string(), z.string())
    .describe(
      "The values its head branch gives the keys the repository declares share: cloud ({issue: ENG-123}), as the CI job read them with nodrail.yaml; names the environment's live policy doesn't share are dropped",
    ),
  merged_at: z.string(),
  merged_unmodified: z.boolean(),
  reverted: z.boolean(),
  churned_lines: z.number().int().nullable(),
  lines_added: z.number().int(),
  cost_usd: usd,
  survived: z
    .boolean()
    .describe(
      "Not reverted, and its churn window passed with at most half its added lines changed again",
    ),
});

const outcomeList = z.object({
  range: z.enum(OUTCOME_RANGES),
  outcomes: z.array(prOutcome),
});

/** A breakdown row's figures, and the window's totals. */
const outcomeFigures = {
  runs: z
    .number()
    .int()
    .describe(
      "Runs measured usage worked on in the window, leaving out each repository's base branch",
    ),
  merge_rate: z
    .number()
    .nullable()
    .describe("Share of those runs whose branch had a PR merged in the window"),
  merged: z.number().int(),
  merged_unmodified: z.number().int(),
  reverted: z.number().int(),
  surviving: z.number().int(),
  churn_rate: z.number().nullable(),
  cost_per_merged_usd: usd,
  cost_per_surviving_usd: usd,
};

const outcomeInsights = z.object({
  by: z.union([z.enum(OUTCOME_BREAKDOWNS), keyBreakdown]),
  totals: z.object(outcomeFigures),
  truncated: z
    .boolean()
    .describe(
      "More PRs merged in the window than one read counts; the figures cover the newest",
    ),
  rows: z.array(
    z.object({ key: z.string(), label: z.string(), ...outcomeFigures }),
  ),
});

export const outcomeOperations = [
  operation(
    "post",
    "/outcomes",
    "Submit merged PR outcomes from CI (counts and states only)",
    {
      auth: "github",
      body: prOutcomeInput,
      result: z.object({ stored: z.number().int(), ignored: z.number().int() }),
    },
  ),
  operation("get", "/outcomes", "List merged PRs with their run's cost", {
    auth: read,
    query: input.outcomesQuery,
    result: outcomeList,
  }),
  operation(
    "get",
    "/insights/outcomes",
    "Read merge, revert and churn rates and cost per merged and surviving PR",
    { auth: read, query: input.outcomeInsightsQuery, result: outcomeInsights },
  ),
  operation(
    "patch",
    "/verifiers/{id}",
    "Let an evidence verifier send PR outcomes, or stop it",
    { auth: write, query: input.environmentQuery, body: updateVerifierInput },
  ),
];
