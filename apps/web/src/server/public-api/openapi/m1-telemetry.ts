import { z } from "zod";
import * as input from "@/contracts/v1/public-api";
import { AGENT_SCOPES, TOKEN_TYPES } from "@/contracts/v1/usage";
import { operation } from "./operation";

/** M1: the agents' own usage telemetry in, and measured usage out. */

const telemetry = {
  runtime: "telemetry:write",
  personal: "inventory:write",
} as const;
const read = { management: "read" } as const;

const partial = (field: "rejectedDataPoints" | "rejectedLogRecords") =>
  z.object({
    partialSuccess: z
      .object({
        [field]: z.string().describe("How many were refused, as a count"),
        errorMessage: z.string(),
      })
      .optional(),
  });

const otlpBody = (field: "resourceMetrics" | "resourceLogs") =>
  z.object({ [field]: z.array(z.unknown()) });

/** The API answers in snake_case (wire.ts). */
const snake = (key: string) =>
  key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

const tokenCounts = z.object(
  Object.fromEntries(
    TOKEN_TYPES.map((type) => [snake(type), z.number().int()]),
  ),
);
const usd = z.string().describe("USD as a decimal string").nullable();
/** Tokens no cost covers. */
export const unpricedTokens = z
  .number()
  .int()
  .describe(
    "Tokens of requests that have no cost, reported or estimated (a model or service tier without a known price): not counted in cost_usd",
  );
/** Of a cost, the part Nodrail estimated. */
export const estimatedUsd = usd.describe(
  "Of cost_usd, the part Nodrail estimated from the tokens at the model's list API price, because the telemetry reported no cost (Codex); null when none of it was estimated",
);

export const runUsage = z.object({
  source: z.literal("telemetry"),
  cost_usd: usd,
  estimated_cost_usd: estimatedUsd,
  unpriced_tokens: unpricedTokens,
  tokens: tokenCounts,
  by_model: z.array(
    z.object({
      model: z.string().nullable(),
      cost_usd: usd,
      estimated_cost_usd: estimatedUsd,
      unpriced_tokens: unpricedTokens,
      tokens: tokenCounts,
    }),
  ),
  by_scope: z.object(
    Object.fromEntries(AGENT_SCOPES.map((scope) => [scope, tokenCounts])),
  ),
  measured_through: z.string().nullable(),
});

const spendBreakdown = z.object({
  range: z.string(),
  by: z.string(),
  rows: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      cost_usd: usd,
      estimated_cost_usd: estimatedUsd,
      unpriced_tokens: unpricedTokens,
      tokens: tokenCounts,
    }),
  ),
});

export const telemetryOperations = [
  operation(
    "post",
    "/otlp/v1/metrics",
    "Submit an OTLP metrics export from a coding agent (Claude Code's cost and token counters)",
    {
      auth: telemetry,
      body: otlpBody("resourceMetrics"),
      result: partial("rejectedDataPoints"),
      protobuf: true,
    },
  ),
  operation(
    "post",
    "/otlp/v1/logs",
    "Submit an OTLP logs export from a coding agent (Claude Code's api_request, Codex's completed responses)",
    {
      auth: telemetry,
      body: otlpBody("resourceLogs"),
      result: partial("rejectedLogRecords"),
      protobuf: true,
    },
  ),
  operation("get", "/runs/{id}/usage", "Read a run's measured usage", {
    auth: read,
    query: input.environmentQuery,
    result: runUsage,
  }),
  operation(
    "get",
    "/insights/spend",
    "Read measured spend by model, person, project or agent",
    { auth: read, query: input.spendQuery, result: spendBreakdown },
  ),
];
