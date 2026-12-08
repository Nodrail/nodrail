import { render, screen, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import type { RunOverviewDto } from "@/contracts/v1/dashboard";
import type { TelemetryBudgetStandingDto } from "@/contracts/v1/telemetry-budgets";
import { RunAtAGlance, budgetsText, guardsText } from "./run-at-a-glance";
import { RunGuardsPanel, RunOverlapsPanel } from "./run-panels";

const tokens = { input: 1000, output: 200, cacheRead: 0, cacheCreation: 0 };
const digest = "0123456789abcdef0123456789abcdef";

const budget = (
  overrides: Partial<TelemetryBudgetStandingDto> = {},
): TelemetryBudgetStandingDto => ({
  id: "run-spend",
  name: "Run spend",
  unit: "usd_cents",
  used: 150,
  limit: 200,
  state: "ok",
  window: { per: "run", across: "run", endsAt: null },
  measuredThrough: null,
  ...overrides,
});

const run = (overrides: Partial<RunOverviewDto> = {}): RunOverviewDto => ({
  id: "6a1f9c1e-62d4-4d8e-9f0f-1b2c3d4e5f60",
  key: "acme/app/feat-page",
  keys: {},
  installationName: "bot-dev",
  agentKey: "bot",
  createdAt: "2026-11-28T09:00:00.000Z",
  lastActivityAt: new Date().toISOString(),
  steps: 2,
  actions: 7,
  held: 1,
  agents: [],
  holding: null,
  status: "running",
  job: null,
  usage: {
    source: "telemetry",
    costUsd: "1.5",
    estimatedCostUsd: null,
    unpricedTokens: 0,
    tokens,
    byModel: [
      {
        model: "claude-sonnet-4-5",
        costUsd: "1",
        estimatedCostUsd: null,
        unpricedTokens: 0,
        tokens,
      },
      {
        model: "claude-haiku-4-5",
        costUsd: "0.5",
        estimatedCostUsd: null,
        unpricedTokens: 0,
        tokens,
      },
    ],
    byScope: {
      main: tokens,
      subagent: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
      auxiliary: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    },
    measuredThrough: null,
  },
  stop: null,
  active: {
    sessions: 2,
    lastCallAt: null,
    idle: true,
    leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  },
  outcome: {
    repository: "acme/app",
    prNumber: 42,
    headBranch: "feat-page",
    keys: {},
    mergedAt: "2026-11-27T09:00:00.000Z",
    mergedUnmodified: true,
    reverted: false,
    churnedLines: 4,
    linesAdded: 100,
    costUsd: "1.5",
    survived: true,
  },
  budgets: [budget()],
  guards: [
    { id: "no-repeats", kind: "denied", at: "2026-11-28T09:10:00.000Z" },
    { id: "no-repeats", kind: "denied", at: "2026-11-28T09:11:00.000Z" },
  ],
  overlaps: [{ runs: ["acme/app/feat-page", digest], paths: 2 }],
  ...overrides,
});

/** A fact's value by its label. */
const fact = (label: string) =>
  screen.getByText(label, { selector: "dt" }).nextElementSibling!;

describe("a run at a glance", () => {
  test("says in one line each how it stands, what it cost, its budgets, guards, sessions, overlaps and PR", () => {
    render(<RunAtAGlance run={run()} />);
    expect(
      within(fact("State") as HTMLElement).getByText("Step in progress"),
    ).toBeVisible();
    expect(fact("Cost (measured)")).toHaveTextContent("$1.50 · 1.2K tokens");
    expect(fact("Models")).toHaveTextContent(
      "claude-sonnet-4-5, claude-haiku-4-5",
    );
    expect(fact("Budgets")).toHaveTextContent("1 budget, all within");
    expect(fact("Loop guards")).toHaveTextContent("2 calls denied");
    expect(fact("Live")).toHaveTextContent("Idle");
    expect(fact("Live")).toHaveTextContent("2 sessions · no tool call yet");
    expect(fact("Overlaps")).toHaveTextContent("1 run changed the same files");
    expect(fact("Pull request")).toHaveTextContent("acme/app#42 · Survived");
    expect(fact("Actions")).toHaveTextContent("7");
  });

  test("a stopped run names who stopped it; a quiet one reads empty", () => {
    render(
      <RunAtAGlance
        run={run({
          stop: {
            at: "2026-11-28T09:12:00.000Z",
            by: { kind: "guard", guard: "stop-repeats" },
            reason: "guard stop-repeats: outbox ran 3 times",
          },
          usage: null,
          active: null,
          outcome: null,
          budgets: [],
          guards: [],
          overlaps: [],
        })}
      />,
    );
    expect(fact("State")).toHaveTextContent(
      "Stopped by loop guard stop-repeats",
    );
    expect(fact("Cost (measured)")).toHaveTextContent("No telemetry yet");
    expect(fact("Models")).toHaveTextContent("—");
    expect(fact("Budgets")).toHaveTextContent("—");
    expect(fact("Loop guards")).toHaveTextContent("None fired");
    expect(fact("Live")).toHaveTextContent("No session now");
    expect(fact("Overlaps")).toHaveTextContent("None");
    expect(fact("Pull request")).toHaveTextContent("Not merged yet");
  });

  test("budgets name the one furthest along, and guards their stops", () => {
    expect(
      budgetsText([
        budget(),
        budget({ id: "lever", name: "Opus share", state: "lever" }),
        budget({ id: "gone", name: "Day tokens", state: "exhausted" }),
      ]),
    ).toBe("Day tokens: used up · work denied");
    expect(budgetsText([budget({ state: "lever" })])).toBe(
      "Run spend: past a model lever",
    );
    expect(
      guardsText([
        { id: "a", kind: "denied", at: "2026-11-28T09:10:00.000Z" },
        { id: "a", kind: "stopped", at: "2026-11-28T09:10:00.000Z" },
      ]),
    ).toBe("1 call denied · stopped the run once");
  });
});

describe("a run's loop guards and overlaps", () => {
  test("lists each guard event and each overlapping run", () => {
    render(
      <>
        <RunGuardsPanel
          guards={[
            ...run().guards,
            {
              id: "stop-repeats",
              kind: "stopped",
              at: "2026-11-28T09:12:00.000Z",
            },
          ]}
        />
        <RunOverlapsPanel overlaps={run().overlaps} />
      </>,
    );
    const guards = screen.getByRole("region", { name: "Loop guards" });
    const rows = within(guards).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    expect(rows[2]).toHaveTextContent("stop-repeats stopped the run");
    expect(within(rows[2]!).getByText("Stopped")).toBeVisible();
    const overlaps = screen.getByRole("region", { name: "Overlapping runs" });
    expect(overlaps).toHaveTextContent(`run ${digest.slice(0, 12)}`);
    expect(overlaps).toHaveTextContent("2 shared files");
  });

  test("say so when nothing fired and nothing overlaps", () => {
    render(
      <>
        <RunGuardsPanel guards={[]} />
        <RunOverlapsPanel overlaps={[]} />
      </>,
    );
    expect(
      screen.getByText("No loop guard has fired in this run."),
    ).toBeVisible();
    expect(
      screen.getByText("No other run changed the same files."),
    ).toBeVisible();
  });
});
