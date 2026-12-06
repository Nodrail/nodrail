import { render, screen, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import type {
  OutcomeInsightsDto,
  OutcomeTotalsDto,
  PrOutcomeDto,
} from "@/contracts/v1/outcomes";
import { RunItem } from "@/features/reporting/components/local-run-item";
import { localRun } from "../../../../tests/support/local-run-fixture";
import { outcomeLine, outcomeState } from "../presentation";
import { OutcomeInsight } from "./outcome-insight";
import { RunOutcomePanel } from "./run-outcome-panel";

const outcome = (overrides: Partial<PrOutcomeDto> = {}): PrOutcomeDto => ({
  repository: "acme/shop",
  prNumber: 42,
  headBranch: "feat/login",
  keys: {},
  mergedAt: "2026-11-20T10:00:00.000Z",
  mergedUnmodified: true,
  reverted: false,
  churnedLines: 12,
  linesAdded: 80,
  costUsd: "0.42",
  survived: true,
  ...overrides,
});

describe("where a PR stands", () => {
  test("reverted, window open, survived or churned", () => {
    expect(outcomeState(outcome({ reverted: true }))).toBe("Reverted");
    expect(outcomeState(outcome({ churnedLines: null }))).toBe(
      "Churn window open",
    );
    expect(outcomeState(outcome())).toBe("Survived");
    expect(outcomeState(outcome({ survived: false, churnedLines: 60 }))).toBe(
      "Churned",
    );
    expect(outcomeLine(outcome())).toBe(
      "PR acme/shop#42 · merged unmodified · survived · $0.42 measured",
    );
    expect(
      outcomeLine(outcome({ mergedUnmodified: false, costUsd: null })),
    ).toBe("PR acme/shop#42 · merged with changes · survived");
  });
});

describe("run outcome", () => {
  test("the PR, how it merged, where it stands and its measured cost", () => {
    render(<RunOutcomePanel outcome={outcome()} />);
    const panel = screen.getByRole("region", { name: "Pull request outcome" });
    expect(within(panel).getByText("acme/shop#42")).toBeVisible();
    expect(within(panel).getByText("Yes, unmodified")).toBeVisible();
    expect(within(panel).getByText("Survived")).toBeVisible();
    expect(
      within(panel).getByText("12 of 80 added lines changed again"),
    ).toBeVisible();
    expect(within(panel).getByText("$0.42")).toBeVisible();
  });

  test("before its window passes, and without telemetry", () => {
    render(
      <RunOutcomePanel
        outcome={outcome({
          churnedLines: null,
          survived: false,
          costUsd: null,
          mergedUnmodified: false,
        })}
      />,
    );
    expect(
      screen.getByText("Not known until its churn window passes"),
    ).toBeVisible();
    expect(screen.getByText("Not measured")).toBeVisible();
    expect(screen.getByText("No, changed while merging")).toBeVisible();
  });

  test("with no merged PR, says where outcomes come from", () => {
    render(<RunOutcomePanel outcome={null} />);
    expect(screen.getByText(/No merged pull request/)).toBeVisible();
    expect(screen.getByText("nodrail outcome submit")).toBeVisible();
  });
});

const NO_TOTALS: OutcomeTotalsDto = {
  runs: 0,
  mergeRate: null,
  merged: 0,
  mergedUnmodified: 0,
  reverted: 0,
  surviving: 0,
  churnRate: null,
  costPerMergedUsd: null,
  costPerSurvivingUsd: null,
};

/** The five breakdowns, each with the same totals (as the server answers). */
const insights = (
  rows: OutcomeInsightsDto["rows"],
  totals: OutcomeTotalsDto = rows[0] ?? NO_TOTALS,
  truncated = false,
): { agent: OutcomeInsightsDto } & Record<string, OutcomeInsightsDto> => {
  const each = { totals, truncated };
  return {
    agent: { by: "agent", rows, ...each },
    person: { by: "person", rows: [], ...each },
    project: { by: "project", rows, ...each },
    model: { by: "model", rows, ...each },
    "key.issue": {
      by: "key.issue",
      rows: rows.map((row) => ({ ...row, key: "ENG-7", label: "ENG-7" })),
      ...each,
    },
  };
};

const ROW: OutcomeInsightsDto["rows"][number] = {
  key: "a",
  label: "bot",
  runs: 4,
  mergeRate: 0.5,
  merged: 2,
  mergedUnmodified: 1,
  reverted: 1,
  surviving: 1,
  churnRate: 0.15,
  costPerMergedUsd: "0.5",
  costPerSurvivingUsd: "1",
};

describe("outcome insight", () => {
  test("figures for the window, recent merges and each breakdown", () => {
    render(
      <OutcomeInsight
        range="30d"
        outcomes={{
          range: "30d",
          outcomes: [
            outcome(),
            outcome({
              prNumber: 43,
              reverted: true,
              survived: false,
              costUsd: "0.58",
              mergedUnmodified: false,
            }),
          ],
        }}
        insights={insights([ROW])}
      />,
    );
    const section = screen.getByRole("region", {
      name: "Which agent work survives?",
    });
    expect(within(section).getByText(/over the last 30 days/)).toBeVisible();
    // Two merged, one unmodified, one reverted: in the figures and in each
    // of the four tables with rows. $1.00 over two merged, and over the
    // one survivor (both are settled).
    expect(within(section).getAllByText("1 of 2 (50 %)")).toHaveLength(10);
    expect(within(section).getAllByText("$0.50")).toHaveLength(5);
    expect(within(section).getAllByText("$1.00")).toHaveLength(5);
    const recent = within(section).getByRole("table", {
      name: "Recent merged pull requests",
    });
    expect(within(recent).getByText("acme/shop#43")).toBeVisible();
    expect(within(recent).getByText("Reverted")).toBeVisible();
    expect(
      within(section).getByRole("table", { name: "PR outcomes by agent" }),
    ).toBeVisible();
    expect(
      within(section).getByRole("table", { name: "PR outcomes by issue" }),
    ).toBeVisible();
    expect(within(section).getByText("ENG-7")).toBeVisible();
    // 24 of 160 added lines in the figure, and each row's own rate.
    expect(within(section).getAllByText("15 %")).toHaveLength(5);
    // Two of four runs merged a PR: in the figure and in each table.
    expect(within(section).getAllByText("50 %")).toHaveLength(5);
    expect(
      within(section).getByText("Of 4 runs with measured usage"),
    ).toBeVisible();
    expect(within(section).queryByText(/newest of them/)).toBeNull();
    // No row by person: the table says so instead.
    expect(
      within(section).queryByRole("table", { name: "PR outcomes by person" }),
    ).toBeNull();
    expect(
      within(section).getByText("No merged PRs to break down this way."),
    ).toBeVisible();
  });

  test("the figures are the server's totals, not a sum of the listed PRs; a cut-short read says so", () => {
    render(
      <OutcomeInsight
        range="90d"
        // The list holds the newest PRs only.
        outcomes={{ range: "90d", outcomes: [outcome()] }}
        insights={insights(
          [ROW],
          { ...ROW, runs: 9000, mergeRate: 0.6, merged: 5400 },
          true,
        )}
      />,
    );
    expect(screen.getByText("5400")).toBeVisible();
    expect(screen.getByText("60 %")).toBeVisible();
    expect(
      screen.getByText(/these figures and the tables below cover the newest/),
    ).toBeVisible();
  });

  test("no merges yet: dashes and why", () => {
    render(
      <OutcomeInsight
        range="7d"
        outcomes={{ range: "7d", outcomes: [] }}
        insights={insights([])}
      />,
    );
    expect(screen.getByText(/over the last 7 days/)).toBeVisible();
    expect(
      screen.getAllByText("No merged PRs arrived from CI in this window.")
        .length,
    ).toBeGreaterThan(1);
    expect(screen.queryByRole("table")).toBeNull();
  });

  test("a survivor-less window says none survived yet", () => {
    render(
      <OutcomeInsight
        range="7d"
        outcomes={{
          range: "7d",
          outcomes: [outcome({ churnedLines: null, survived: false })],
        }}
        insights={insights([], { ...NO_TOTALS, merged: 1, runs: 1 })}
      />,
    );
    expect(
      screen.getByText("None has survived its churn window yet."),
    ).toBeVisible();
  });
});

describe("local runs", () => {
  test("a local run shows the PR its branch merged as", () => {
    const run = localRun({ outcome: outcome() });
    const { rerender } = render(<RunItem run={run} />);
    expect(
      screen.getByText(
        "PR acme/shop#42 · merged unmodified · survived · $0.42 measured",
      ),
    ).toBeVisible();
    rerender(<RunItem run={{ ...run, outcome: null }} />);
    expect(screen.queryByText(/PR acme\/shop/)).toBeNull();
  });
});
