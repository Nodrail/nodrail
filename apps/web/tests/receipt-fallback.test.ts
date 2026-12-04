// A new hook against a control plane from before checked receipts: what it
// sends first is refused by that server's step input, and the fallback it
// sends next is taken, with no text in it. The older contract is
// origin/main 07afb56's `stepInput`, copied as it was.
import { runContext, runEvent } from "@nodrail/sdk";
import { compilePolicies } from "@nodrail/sdk/yaml";
import { z } from "zod";
import { describe, expect, test } from "vitest";
import { stepInput } from "@/contracts/v1/runtime";
import { stepItem } from "../../../packages/sdk/src/decision-steps";
import { finishedEvent } from "../../../packages/sdk/src/run-steps";

const runStep = runContext.shape.step.unwrap();
const olderStepInput = z
  .object({
    agent: z
      .string()
      .regex(/^[a-z0-9][a-z0-9_-]{0,62}$/)
      .optional(),
    policy_digest: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    run: z.object({ key: runContext.shape.run }).strict(),
    step: runStep,
    event: z.enum(["started", "finished"]),
    receipt: z
      .union([
        runEvent.options[1].pick({
          verdict: true,
          findings: true,
          usage: true,
        }),
        z.object({ text: z.string().max(8192) }).strict(),
      ])
      .optional(),
    via: z.enum(["stop", "handback"]).optional(),
  })
  .strict();

const RULES = `- required_engine_version: 4
- contracts:
    shapes:
      qa-result:
        properties:
          verdict: { values: [pass, fail], role: verdict }
          summary: { type: string, share: cloud }
    receipts:
      qa: { shape: qa-result }
- rule: Start agents
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow
`;

describe("a checked receipt and its fallback", () => {
  test("the older server refuses the first and takes the second, which has no text", () => {
    const compiled = compilePolicies([{ name: "rules.yaml", text: RULES }]);
    if (!compiled.ok) throw new Error("rules");
    const event = finishedEvent({
      document: compiled.document,
      step: { id: "s1", agent: "qa" },
      message:
        "Done.\n\n```nodrail-receipt\nverdict: pass\nsummary: Acme is fine\n```",
      via: "stop",
      at: "2026-12-01T10:00:00.000Z",
      cwd: process.cwd(),
    });
    const sent = stepItem(
      "app/feat",
      event,
      { policyDigest: null, document: compiled.document, shareText: true },
      { message: null, via: "stop" },
    )!;
    expect(stepInput.safeParse(sent.item).success).toBe(true);
    expect(olderStepInput.safeParse(sent.item).success).toBe(false);
    expect(olderStepInput.parse(sent.fallback)).toMatchObject({
      receipt: { verdict: "pass", findings: [], usage: {} },
    });
    expect(JSON.stringify(sent.fallback)).not.toContain("Acme");
  });
});
