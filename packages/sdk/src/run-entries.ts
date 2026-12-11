// Gates and budgets as written in rule files. Compiled in compile-runs.ts.
import { z } from "zod";
import { mode, refName, ruleFields } from "./file-fields.ts";

const { effect: _effect, ...matchFields } = ruleFields;
/** Only `deny`, the default; any other word is refused with what to write (removed-syntax.ts). */
const holdEffect = z.string();

const requirementEntry = z
  .strictObject({
    /** A receipt requirement names an agent, and its verdicts or a `where`. */
    agent: z.string().optional(),
    verdict: z
      .union([z.string(), z.array(z.string()).min(1).max(20)])
      .optional(),
    since: z
      .union([
        z.string(),
        z.array(z.string()).max(50),
        z.strictObject({ list: refName }),
      ])
      .optional(),
    // Engine version 4: checked against the agent's declared receipt contract.
    where: z.record(z.string(), z.unknown()).optional(),
    authority: z.string().optional(),
    subject: z.string().optional(),
    // Engine version 5: a requirement on evidence (S05), instead of an agent.
    evidence: z.string().optional(),
    // Engine version 10: a requirement on a saved query of the runs' steps,
    // its key bound to this run's value with `per`.
    query: z.string().optional(),
    per: z.string().optional(),
    // Engine version 10: evidence only this recent, and this many times.
    max_age: z.string().optional(),
    count: z.number().optional(),
  })
  .refine(
    (entry) => {
      const named = [entry.agent, entry.evidence, entry.query].filter(
        (value) => value !== undefined,
      ).length;
      if (named !== 1) return false;
      if (entry.query === undefined && entry.per !== undefined) return false;
      // Age and count read evidence events; a receipt's last step decides.
      if (
        entry.evidence === undefined &&
        (entry.max_age !== undefined || entry.count !== undefined)
      )
        return false;
      return (
        entry.agent !== undefined ||
        (entry.verdict === undefined && entry.since === undefined)
      );
    },
    {
      message:
        "A requirement names an agent (with its verdict, a where, or both), an evidence with its authority (and its max_age or count), or a query",
    },
  );

/**
 * Engine version 4: the declared contracts gates and receipts read, as
 * `nodrail.yaml` declares them (`shapes`, `receipts`) and the Agents that
 * pick a receipt. Checked in full by the contracts compiler. Only what this
 * engine enforces is accepted: any other contract key is refused.
 */
export const contractsItem = z.strictObject({
  contracts: z.strictObject({
    shapes: z.record(z.string(), z.unknown()).optional(),
    receipts: z.record(z.string(), z.unknown()).optional(),
    // Engine version 5: evidence a gate requirement can read (S05).
    evidence: z.record(z.string(), z.unknown()).optional(),
    // Keys runs are grouped and limited by; the compiler checks each.
    keys: z.record(z.string(), z.unknown()).optional(),
    // A receipt, a brief (S02) or both; the compiler checks each.
    agents: z
      .record(
        z.string(),
        z.strictObject({
          receipt: z.string().optional(),
          brief: z.unknown().optional(),
        }),
      )
      .optional(),
    // S03: each operation's input. A result (S04) is read where the call
    // is mediated, never by this hook, so `output` is refused here.
    connections: z
      .record(
        z.string(),
        z.strictObject({
          operations: z.record(
            z.string(),
            z.strictObject({ input: z.string() }),
          ),
        }),
      )
      .optional(),
  }),
});
export type ContractsEntry = z.infer<typeof contractsItem>["contracts"];
export type RequirementEntry = z.infer<typeof requirementEntry>;

const gateFields = {
  ...matchFields,
  requires: z.array(requirementEntry).min(1).max(20).optional(),
  otherwise: holdEffect.optional(),
};
export type GateFields = {
  [K in keyof typeof gateFields]?: z.infer<(typeof gateFields)[K]>;
};

export const gateItem = z.strictObject({
  gate: z.string().min(1).max(200),
  ...gateFields,
  override: z
    .partialRecord(
      z.enum(Object.keys(gateFields) as [string, ...string[]]),
      mode,
    )
    .optional(),
});

const budgetFields = {
  id: z.string().optional(),
  title: z.string().max(120).optional(),
  desc: z.string().max(500).optional(),
  step_agent: z.string().nullable().optional(),
  per: z.enum(["step", "run", "day"]).optional(),
  tool_calls: z.number().optional(),
  /**
   * A number: agent-reported, or with `source: measured` the host's
   * measured subagent tokens. Engine version 6: `{ source: telemetry }`, the
   * tokens the agents' own telemetry measured, by type and model.
   */
  tokens: z
    .union([
      z.number(),
      z.strictObject({
        source: z.literal("telemetry"),
        types: z.array(z.string()).optional(),
        model: z.string().optional(),
      }),
    ])
    .optional(),
  usd: z.number().optional(),
  /** Engine version 6: the spend the agents' own telemetry measured, in US cents. */
  spend: z
    .strictObject({
      source: z.literal("telemetry"),
      model: z.string().optional(),
    })
    .optional(),
  /** Engine version 6: past a share of a telemetry budget, deny subagents on a model. */
  models: z
    .array(
      z.strictObject({
        model: z.string(),
        deny_subagents_at_percent: z.number(),
      }),
    )
    .optional(),
  // Engine version 5 (C03): numeric budgets.
  count: z.strictObject({ tool: z.string(), operation: z.string() }).optional(),
  sum: z
    .strictObject({ tool: z.string(), operation: z.string(), path: z.string() })
    .optional(),
  unit: z.string().optional(),
  limit: z.number().optional(),
  timezone: z.string().optional(),
  /** `person` is for telemetry budgets only. */
  across: z.enum(["run", "environment", "person"]).optional(),
  /** `tokens` the host measured, rather than what agents reported. */
  source: z.literal("measured").optional(),
  warn_at: z.number().nullable().optional(),
  otherwise: holdEffect.optional(),
  /**
   * Engine version 11: `allow` goes ahead uncounted when the control plane
   * can't answer, on a budget it counts.
   */
  unreachable: z.enum(["deny", "allow"]).optional(),
  enabled: z.boolean().optional(),
};
export type BudgetFields = {
  [K in keyof typeof budgetFields]?: z.infer<(typeof budgetFields)[K]>;
};

/** A loop guard (engine version 6). Compiled in compile-guards.ts. */
const guardEntry = z.strictObject({
  guard: z.string().min(1).max(200),
  id: z.string().optional(),
  title: z.string().max(120).optional(),
  desc: z.string().max(500).optional(),
  repeats: z.number().optional(),
  failures: z.number().optional(),
  tool: z.string().optional(),
  operation: z.string().optional(),
  step_agent: z.string().nullable().optional(),
  /** `deny`, the default, or `stop_run`. */
  // oxlint-disable-next-line unicorn/no-thenable -- the roadmap fixes the field as `then: "deny" | "stop_run"`, a string, never a function
  then: z.string().optional(),
  enabled: z.boolean().optional(),
});
export type GuardFields = Omit<z.infer<typeof guardEntry>, "guard">;
const guardFields = Object.keys(guardEntry.shape).filter(
  (field) => field !== "guard",
) as [string, ...string[]];

export const guardItem = guardEntry.extend({
  override: z
    .partialRecord(z.enum(guardFields), z.literal("replace"))
    .optional(),
});

export const budgetItem = z.strictObject({
  budget: z.string().min(1).max(200),
  ...budgetFields,
  override: z
    .partialRecord(
      z.enum(Object.keys(budgetFields) as [string, ...string[]]),
      z.literal("replace"),
    )
    .optional(),
});
