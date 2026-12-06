// Telemetry budgets (engine level 6, document version 5): compiling them,
// what the document carries, and the words a standing is denied with.
import { describe, expect, test } from "vitest";
import { compilePolicies } from "../src/compile.ts";
import { describeBudget } from "../src/permission-budgets.ts";
import { permissionChanges } from "../src/permission-changes.ts";
import {
  limitsOf,
  policyDocument,
  telemetryBudgetsOf,
  type PolicyDocument,
} from "../src/policies.ts";
import { renderPolicies } from "../src/render.ts";
import { runEventSpan } from "../src/reporting-spans.ts";
import {
  amountText,
  exhaustedReason,
  leverMatches,
  leverModel,
  leverReason,
  modelMatches,
  standingDenial,
  standingRefusal,
  telemetryBudget,
  telemetryBudgetStanding,
  type TelemetryBudgetStanding,
} from "../src/telemetry-budget.ts";

const LEVEL = "- required_engine_version: 6\n";
const RUN_SPEND = `- budget: Run spend
  id: run-spend
  spend: { source: telemetry }
  unit: usd_cents
  limit: 2000
  per: run
  across: run
  models:
    - { model: "claude-opus-*", deny_subagents_at_percent: 50 }
`;
const OPUS_OUTPUT = `- budget: Opus output per person per day
  id: opus-output
  tokens: { source: telemetry, types: [output], model: "claude-opus-*" }
  limit: 2000000
  per: day
  timezone: Europe/Madrid
  across: person
`;

function compiled(text: string) {
  const result = compilePolicies([{ name: "rules.yaml", text }]);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.document;
}

const issues = (text: string) => {
  const result = compilePolicies([{ name: "rules.yaml", text }]);
  return result.ok ? [] : result.issues.map((issue) => issue.message);
};

describe("compiling telemetry budgets", () => {
  test("the roadmap's two budgets compile to a version 5 document", () => {
    const document = compiled(LEVEL + RUN_SPEND + OPUS_OUTPUT);
    expect(document.version).toBe(5);
    expect(telemetryBudgetsOf(document)).toEqual([
      {
        id: "run-spend",
        name: "Run spend",
        agent: null,
        measure: { kind: "spend", model: null },
        unit: "usd_cents",
        source: "telemetry",
        label: "measured-spend",
        limit: 2000,
        per: "run",
        timezone: null,
        across: "run",
        models: [{ model: "claude-opus-*", atPercent: 50 }],
        effect: "deny",
      },
      {
        id: "opus-output",
        name: "Opus output per person per day",
        agent: null,
        measure: {
          kind: "telemetry_tokens",
          types: ["output"],
          model: "claude-opus-*",
        },
        unit: "tokens",
        source: "telemetry",
        label: "measured-spend",
        limit: 2000000,
        per: "day",
        timezone: "Europe/Madrid",
        across: "person",
        models: [],
        effect: "deny",
      },
    ]);
    // The ledgers never count them: they aren't numeric budgets.
    expect(limitsOf(document)).toEqual([]);
  });

  test("tokens count every type by default, and numeric budgets sit beside them", () => {
    const document = compiled(
      `${LEVEL}- budget: Tokens
  id: tokens
  tokens: { source: telemetry }
  limit: 10
  per: run
- budget: Publications
  id: publications
  count: { tool: outbox, operation: publish }
  limit: 3
  per: run
`,
    );
    expect(document.version).toBe(5);
    expect(telemetryBudgetsOf(document)[0]?.measure).toEqual({
      kind: "telemetry_tokens",
      types: ["input", "output", "cacheRead", "cacheCreation"],
      model: null,
    });
    expect(limitsOf(document).map(({ id }) => id)).toEqual(["publications"]);
  });

  test("a file without telemetry budgets compiles exactly as before", () => {
    const numeric = `- required_engine_version: 5
- budget: Publications
  id: publications
  count: { tool: outbox, operation: publish }
  limit: 3
  per: run
`;
    const document = compiled(numeric);
    expect(document.version).toBe(4);
    expect(telemetryBudgetsOf(document)).toEqual([]);
  });

  test("telemetry budgets need engine level 6, so older engines refuse the file", () => {
    expect(issues(`- required_engine_version: 5\n${RUN_SPEND}`)).toEqual([
      'Budget "Run spend": telemetry budgets need required_engine_version: 6 in this file, so older engines refuse it.',
    ]);
  });

  test("agent-reported usd stays banned word for word; USD is measured spend only", () => {
    expect(
      issues(`- required_engine_version: 5
- budget: Dollars
  usd: 5
  limit: 500
  per: run
  across: run
`),
    ).toEqual([
      'Budget "Dollars": tool_calls and usd are agent-reported budgets; a numeric budget counts with count, sum or tokens (source: measured).',
    ]);
    expect(
      issues(`${LEVEL}- budget: Dollars
  spend: { source: telemetry }
  usd: 5
  limit: 500
  per: run
`),
    ).toEqual([
      'Budget "Dollars": usd: usd is an agent-reported amount; measured spend is spend: { source: telemetry }, in usd_cents.',
    ]);
  });

  test.each([
    [
      "per: step",
      "  spend: { source: telemetry }\n  limit: 5\n  per: step\n",
      "telemetry measures runs and days, not steps: use per: run or per: day.",
    ],
    [
      "a day without a timezone",
      "  spend: { source: telemetry }\n  limit: 5\n  per: day\n  across: run\n",
      "per: day needs timezone, an IANA name such as Europe/Madrid.",
    ],
    [
      "a day without across",
      "  spend: { source: telemetry }\n  limit: 5\n  per: day\n  timezone: UTC\n",
      "per: day needs across: run (this run today), environment (every run's) or person (each person's).",
    ],
    [
      "a timezone on a run",
      "  spend: { source: telemetry }\n  limit: 5\n  per: run\n  timezone: UTC\n",
      "Only per: day has a timezone.",
    ],
    [
      "an unknown timezone",
      "  spend: { source: telemetry }\n  limit: 5\n  per: day\n  timezone: Mars/Base\n  across: run\n",
      "Mars/Base isn't an IANA timezone.",
    ],
    [
      "no limit",
      "  spend: { source: telemetry }\n  per: run\n",
      "A telemetry budget needs a limit.",
    ],
    [
      "a fractional limit",
      "  spend: { source: telemetry }\n  limit: 1.5\n  per: run\n",
      "A telemetry budget's limit is a whole number above 0, in usd_cents.",
    ],
    [
      "spend in tokens",
      "  spend: { source: telemetry }\n  unit: tokens\n  limit: 5\n  per: run\n",
      "A spend budget is in usd_cents.",
    ],
    [
      "spend and tokens",
      "  spend: { source: telemetry }\n  tokens: { source: telemetry }\n  limit: 5\n  per: run\n",
      "A telemetry budget counts one thing: spend or tokens.",
    ],
    [
      "a person's agent-reported tokens",
      "  tokens: 5\n  per: run\n  across: person\n",
      "A telemetry budget counts spend: { source: telemetry } or tokens: { source: telemetry }.",
    ],
    [
      "an unknown token type",
      "  tokens: { source: telemetry, types: [reasoning] }\n  limit: 5\n  per: run\n",
      "Token types are input, output, cacheRead, cacheCreation.",
    ],
    [
      "a token type twice",
      "  tokens: { source: telemetry, types: [output, output] }\n  limit: 5\n  per: run\n",
      "Name each token type once.",
    ],
    [
      "a model that isn't one",
      '  spend: { source: telemetry, model: "claude opus" }\n  limit: 5\n  per: run\n',
      "A model is a name such as claude-opus-4-1, or a glob with * such as claude-opus-*.",
    ],
    [
      "a lever past 100 %",
      '  spend: { source: telemetry }\n  limit: 5\n  per: run\n  models: [{ model: "claude-opus-*", deny_subagents_at_percent: 120 }]\n',
      "deny_subagents_at_percent is a whole number from 1 to 100.",
    ],
    [
      "a step's agent",
      "  spend: { source: telemetry }\n  limit: 5\n  per: run\n  step_agent: dev\n",
      "step_agent: telemetry measures the whole run, every agent in it, so it can't be held to one step's agent.",
    ],
    [
      "warn_at",
      "  spend: { source: telemetry }\n  limit: 5\n  per: run\n  warn_at: 2\n",
      "warn_at: warn_at is for agent-reported budgets.",
    ],
    [
      "count",
      "  spend: { source: telemetry }\n  count: { tool: a, operation: b }\n  limit: 5\n  per: run\n",
      "count: count is counted by the hook, not by telemetry.",
    ],
  ])("refuses %s", (_name, fields, message) => {
    expect(issues(`${LEVEL}- budget: Spend\n${fields}`)).toEqual([
      `Budget "Spend": ${message}`,
    ]);
  });

  test("ids stay unique across numeric and telemetry budgets", () => {
    expect(
      issues(
        `${LEVEL}${RUN_SPEND}- budget: Publications
  id: run-spend
  count: { tool: outbox, operation: publish }
  limit: 3
  per: run
`,
      ),
    ).not.toEqual([]);
  });

  test("a version 5 document can't be rendered back to rule files yet", () => {
    expect(() => renderPolicies(compiled(LEVEL + RUN_SPEND))).toThrow(
      /version 5 policy/,
    );
  });
});

describe("the document carries them strictly", () => {
  const budget = telemetryBudgetsOf(compiled(LEVEL + RUN_SPEND))[0]!;

  test("its unit follows its measure, and only a day names its timezone", () => {
    expect(telemetryBudget.safeParse(budget).success).toBe(true);
    for (const wrong of [
      { ...budget, unit: "tokens" },
      { ...budget, timezone: "UTC" },
      { ...budget, per: "day" },
      { ...budget, per: "step" },
      { ...budget, agent: "dev" },
      { ...budget, label: "measured-usage" },
      { ...budget, models: [{ model: "claude-opus-*", atPercent: 0 }] },
    ])
      expect(telemetryBudget.safeParse(wrong).success).toBe(false);
  });

  test("a version 4 document can't carry one; a version 5 one can", () => {
    const document = compiled(LEVEL + RUN_SPEND) as Extract<
      PolicyDocument,
      { version: 5 }
    >;
    expect(policyDocument.safeParse(document).success).toBe(true);
    expect(policyDocument.safeParse({ ...document, version: 4 }).success).toBe(
      false,
    );
  });
});

describe("model globs and levers", () => {
  test("* stands for any run of characters; everything else for itself", () => {
    expect(modelMatches("claude-opus-*", "claude-opus-4-1")).toBe(true);
    expect(modelMatches("claude-opus-*", "claude-opus-4-1[1m]")).toBe(true);
    expect(modelMatches("claude-opus-*", "claude-sonnet-4-5")).toBe(false);
    expect(modelMatches("claude-opus-4.1", "claude-opus-4x1")).toBe(false);
    expect(modelMatches("*sonnet*", "us.anthropic.claude-sonnet-4")).toBe(true);
    expect(modelMatches("claude-sonnet-4-5[1m]", "claude-sonnet-4-5[1m]")).toBe(
      true,
    );
  });

  test("a lever matches Claude Code's model aliases by family", () => {
    for (const glob of [
      "claude-opus-*",
      "*opus*",
      "claude-*",
      "*",
      "claude-opus-4-*",
      "claude-opus-4-5",
    ])
      for (const alias of ["opus", "opus[1m]", "OPUS", "opusplan"])
        expect([glob, alias, leverMatches(glob, alias)]).toEqual([
          glob,
          alias,
          true,
        ]);
    for (const glob of ["claude-sonnet-*", "*haiku*", "claude-opus-4-5"])
      expect(leverMatches(glob, "haiku")).toBe(glob === "*haiku*");
    // opusplan works on Sonnet too.
    expect(leverMatches("claude-sonnet-*", "opusplan")).toBe(true);
    expect(leverMatches("claude-opus-*", "sonnet")).toBe(false);
    // Full names are matched as they are; other words are no alias.
    expect(leverMatches("claude-opus-*", "claude-opus-4-1")).toBe(true);
    expect(leverMatches("claude-opus-*", "claude-sonnet-4-5")).toBe(false);
    expect(leverMatches("claude-opus-*", "constructor")).toBe(false);
    expect(leverMatches("opus", "opus")).toBe(true);
  });

  test("inherit, nothing or a name that can't be a model never matches a lever", () => {
    expect(leverModel("inherit")).toBeNull();
    expect(leverModel(undefined)).toBeNull();
    expect(leverModel("")).toBeNull();
    expect(leverModel("not a model")).toBeNull();
    expect(leverModel("claude-opus-4-1")).toBe("claude-opus-4-1");
  });
});

describe("the words a standing is denied with", () => {
  const standing = (
    patch: Partial<TelemetryBudgetStanding>,
  ): TelemetryBudgetStanding => ({
    id: "run-spend",
    name: "Run spend",
    unit: "usd_cents",
    used: 2013,
    limit: 2000,
    state: "exhausted",
    window: { per: "run", across: "run", endsAt: null },
    measuredThrough: null,
    ...patch,
  });

  test("used up, in the roadmap's words", () => {
    expect(exhaustedReason(standing({}))).toBe(
      "Nodrail: budget run-spend used $20.13 of $20.00 this run (measured by telemetry, about a minute behind). Further work in this run is denied.",
    );
    expect(
      exhaustedReason(
        standing({
          id: "opus-output",
          unit: "tokens",
          used: 2_000_512,
          limit: 2_000_000,
          window: {
            per: "day",
            across: "person",
            endsAt: "2026-11-28T23:00:00.000Z",
          },
        }),
      ),
    ).toBe(
      "Nodrail: budget opus-output used 2,000,512 tokens of 2,000,000 tokens today for this person (measured by telemetry, about a minute behind). Further work is denied until the window resets at 2026-11-28T23:00:00.000Z.",
    );
    expect(
      exhaustedReason(
        standing({
          window: { per: "day", across: "environment", endsAt: null },
        }),
      ),
    ).toContain("today in this environment");
  });

  test("a spend budget with unpriced usage holds, and says why", () => {
    const held = standing({ used: 512, unpricedTokens: 1_000_000 });
    expect(exhaustedReason(held)).toBe(
      "Nodrail: budget run-spend can't count 1,000,000 tokens this run from a model with no known price, so it can't tell what was spent ($5.12 of $20.00 priced). Further work in this run is denied.",
    );
    expect(standingDenial({ budgets: [held] }, { model: null })).toEqual({
      reason: exhaustedReason(held),
      budget: "run-spend",
    });
    expect(telemetryBudgetStanding.safeParse(held).success).toBe(true);
  });

  test("a lever, in the roadmap's words", () => {
    expect(
      leverReason("run-spend", { model: "claude-opus-*", atPercent: 50 }),
    ).toBe(
      "Nodrail: budget run-spend is past 50 %: subagents on claude-opus-* are denied; start it on another model.",
    );
  });

  test("used up denies everything; a lever only a subagent on its model", () => {
    const lever = standing({
      used: 1200,
      state: "lever",
      lever: { model: "claude-opus-*", atPercent: 50 },
    });
    expect(standingRefusal({ budgets: [lever] }, { model: null })).toBeNull();
    expect(
      standingRefusal({ budgets: [lever] }, { model: "claude-sonnet-4-5" }),
    ).toBeNull();
    expect(
      standingRefusal({ budgets: [lever] }, { model: "claude-opus-4-1" }),
    ).toContain("is past 50 %");
    expect(standingRefusal({ budgets: [lever] }, { model: "opus" })).toContain(
      "is past 50 %",
    );
    expect(
      standingRefusal({ budgets: [lever] }, { model: "sonnet" }),
    ).toBeNull();
    expect(
      standingRefusal({ budgets: [lever, standing({})] }, { model: null }),
    ).toContain("used $20.13");
    expect(
      standingRefusal(
        { budgets: [standing({ state: "ok", used: 3 })] },
        {
          model: "claude-opus-4-1",
        },
      ),
    ).toBeNull();
  });

  test("amounts read as people read them", () => {
    expect(amountText("usd_cents", 5)).toBe("$0.05");
    expect(amountText("usd_cents", 123456)).toBe("$1,234.56");
    expect(amountText("tokens", 1234)).toBe("1,234 tokens");
  });
});

describe("permission changes and reporting", () => {
  test("a telemetry budget's limit, reach and levers say what changed", () => {
    const before = compiled(LEVEL + RUN_SPEND);
    const after = compiled(
      LEVEL +
        RUN_SPEND.replace("limit: 2000", "limit: 1000")
          .replace("across: run", "across: environment")
          .replace(
            "deny_subagents_at_percent: 50",
            "deny_subagents_at_percent: 40",
          ),
    );
    const [change] = permissionChanges(before, after);
    expect(change?.impact).toBe("changed");
    const texts = change?.summary.split("; ") ?? [];
    expect(texts).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "limit 2000 US cents of measured spend per run",
        ),
        "across run → environment",
        expect.stringContaining("model levers"),
      ]),
    );
    expect(describeBudget(telemetryBudgetsOf(after)[0]!)).toBe(
      "1000 US cents of measured spend per run across the environment (Measured spend · stops further work)",
    );
    const person = compiled(LEVEL + OPUS_OUTPUT);
    expect(describeBudget(telemetryBudgetsOf(person)[0]!)).toBe(
      "2000000 measured output tokens on claude-opus-* per day in Europe/Madrid per person (Measured spend · stops further work)",
    );
  });

  test("budget events report the budget, amounts and states, never the raw key or a note", () => {
    const base = {
      step: null,
      agent: "main",
      at: "2026-11-28T10:00:00.000Z",
      key: "toolu_secret_call",
    };
    const span = (event: Parameters<typeof runEventSpan>[0]["event"]) =>
      runEventSpan({ run: "r", event, host: "claude-code", machine: "m" })
        .attributes;
    const reserved = span({
      ...base,
      type: "budget.reserved",
      budget: "publications",
      amount: 3,
      unit: "calls",
      tool: "outbox",
      operation: "publish",
      input_sha256: null,
    });
    expect(reserved).toMatchObject({
      "nodrail.run.event": "budget.reserved",
      "nodrail.budget": "publications",
      "nodrail.amount": "3",
      "nodrail.unit": "calls",
      "nodrail.tool": "outbox",
      "nodrail.operation": "publish",
      "nodrail.call": expect.stringMatching(/^[0-9a-f]{32}$/),
    });
    const settled = span({
      ...base,
      type: "budget.settled",
      state: "released",
      by: "person",
      note: "a private note",
    });
    expect(settled["nodrail.state"]).toBe("released");
    expect(settled["nodrail.call"]).toBe(reserved["nodrail.call"]);
    const measured = span({
      ...base,
      type: "budget.measured",
      tool: "outbox",
      operation: "publish",
      path: "result.count",
      amount: null,
    });
    expect(measured["nodrail.measured.path"]).toBe("result.count");
    expect(measured).not.toHaveProperty("nodrail.amount");
    for (const attributes of [reserved, settled, measured])
      expect(JSON.stringify(attributes)).not.toMatch(
        /toolu_secret_call|a private note/,
      );
  });
});
