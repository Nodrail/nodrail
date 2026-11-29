// Telemetry budgets in the CLI (M2): plan says what each counts and that only
// a control-plane-managed connection enforces it, refusing activation
// without one; they settle nothing, so they register no outcome hook; and
// `nodrail budgets status` and `contracts explain` say where they are counted.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { usesLimits } from "../src/setup/claude-code.ts";
import { RESOURCES, locked } from "./support/setup-project.ts";

const TELEMETRY = `- required_engine_version: 6
- rule: Read anything
  tool: files
  operation: file.read
  resource: { kind: path, match: any }
  effect: allow
- budget: Run spend
  id: run-spend
  spend: { source: telemetry }
  limit: 2000
  per: run
  across: run
  models:
    - { model: "claude-opus-*", deny_subagents_at_percent: 50 }
- budget: Opus output per person per day
  id: opus-output
  tokens: { source: telemetry, types: [output], model: "claude-opus-*" }
  limit: 2000000
  per: day
  timezone: Europe/Madrid
  across: person
`;

const withPolicy = (policy: string) => ({
  ...RESOURCES,
  "policies/base.yaml": policy,
});

/** A locked project in its own git repository, so its runs are its own. */
async function repoProject(policy: string) {
  const p = await locked(withPolicy(policy));
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: p.cwd, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  git("init", "-q", "-b", "main");
  const who = ["-c", "user.name=t", "-c", "user.email=t@t"];
  git(...who, "add", "-A");
  git(...who, "commit", "-q", "-m", "one");
  return p;
}

describe("plan and activation", () => {
  test("says what each telemetry budget counts, and refuses activation without a control plane", async () => {
    const p = await locked(withPolicy(TELEMETRY));
    const { code, out } = await p.run("plan");
    expect(code).toBe(1);
    expect(out).toContain(
      "Run spend: 2000 usd_cents per run, across run · Measured spend · stops further work; counts the spend the agents' telemetry measured",
    );
    expect(out).toContain(
      "Opus output per person per day: 2000000 tokens per day (Europe/Madrid), across person · Measured spend · stops further work; counts the output tokens the agents' telemetry measured on claude-opus-*",
    );
    expect(out).toContain(
      "! Budget run-spend is measured by telemetry: telemetry budgets are enforced only on a control-plane-managed connection; the hook would deny every call they cover.",
    );
    // Apply refuses the same way, and writes no settings.
    const applied = await p.run("apply", "--yes");
    expect([applied.code, existsSync(join(p.cwd, ".claude"))]).toEqual([
      1,
      false,
    ]);
  });

  test("plan --json lists the levers with how the control plane enforces them", async () => {
    const p = await locked(withPolicy(TELEMETRY));
    const plan = JSON.parse((await p.run("plan", "--json")).out) as {
      accountable: {
        budgets: { id: string; enforced: string; failure: string | null }[];
      };
    };
    expect(plan.accountable.budgets[0]).toMatchObject({
      id: "run-spend",
      enforced: expect.stringContaining(
        "subagents on claude-opus-* denied past 50 %",
      ),
      failure: expect.stringContaining("control-plane-managed connection"),
    });
  });

  test("they settle nothing, so they need no outcome hook", () => {
    expect(usesLimits(TELEMETRY)).toBe(false);
    expect(
      usesLimits(
        `${TELEMETRY}- budget: Publications
  id: publications
  count: { tool: outbox, operation: publish }
  limit: 3
  per: run
`,
      ),
    ).toBe(true);
  });
});

describe("reading them out", () => {
  test("budgets status lists them as counted by the control plane", async () => {
    const p = await repoProject(TELEMETRY);
    const status = await p.run(
      "budgets",
      "status",
      "--policy",
      "policies/base.yaml",
    );
    expect(status.err).toBe("");
    expect(status.code).toBe(0);
    expect(status.out).toContain(
      "run-spend · Measured spend · stops further work · per run, across run",
    );
    expect(status.out).toContain(
      "2000 usd_cents, measured by the agents' telemetry: only the control plane counts it",
    );
    const json = JSON.parse(
      (
        await p.run(
          "budgets",
          "status",
          "--policy",
          "policies/base.yaml",
          "--json",
        )
      ).out,
    ) as { budgets: unknown[]; telemetry: { id: string; unit: string }[] };
    expect(json.budgets).toEqual([]);
    expect(json.telemetry.map(({ id, unit }) => [id, unit])).toEqual([
      ["run-spend", "usd_cents"],
      ["opus-output", "tokens"],
    ]);
  });

  test("contracts explain says what a telemetry budget measures and who enforces it", async () => {
    const p = await locked(withPolicy(TELEMETRY));
    const spend = await p.run("contracts", "explain", "run-spend");
    expect(spend.out).toContain(
      'Budget "Run spend" (id run-spend): Measured spend · stops further work',
    );
    expect(spend.out).toContain(
      "Counts: the spend the agents' own telemetry measured, in US cents",
    );
    expect(spend.out).toContain("Limit: 2000 usd_cents per run, across run");
    expect(spend.out).toContain("Enforced by: the control plane");
    const tokens = await p.run("contracts", "explain", "opus-output");
    expect(tokens.out).toContain(
      "Counts: the output tokens the agents' own telemetry measured on claude-opus-*",
    );
    expect(tokens.out).toContain(
      "Limit: 2000000 tokens per day in Europe/Madrid, across person",
    );
  });
});
