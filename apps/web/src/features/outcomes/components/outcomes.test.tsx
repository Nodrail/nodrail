import { render, screen, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import type {
  OutcomeBreakdown,
  OutcomeInsightsDto,
  PrOutcomeDto,
} from "@/contracts/v1/outcomes";
import type { LocalRunDto } from "@/contracts/v1/reporting";
import { RunItem } from "@/features/reporting/components/local-run-item";
import { outcomeLine, outcomeState } from "../presentation";
import { OutcomeInsight } from "./outcome-insight";
import { RunOutcomePanel } from "./run-outcome-panel";

const outcome = (overrides: Partial<PrOutcomeDto> = {}): PrOutcomeDto => ({
  repository: "acme/shop",
  prNumber: 42,
  headBranch: "feat/login",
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

const insights = (
  rows: OutcomeInsightsDto["rows"],
): Record<OutcomeBreakdown, OutcomeInsightsDto> => ({
  agent: { by: "agent", rows },
  person: { by: "person", rows: [] },
  project: { by: "project", rows },
  model: { by: "model", rows },
});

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
        insights={insights([
          {
            key: "a",
            label: "bot",
            merged: 2,
            mergedUnmodified: 1,
            reverted: 1,
            surviving: 1,
            churnRate: 0.15,
            costPerMergedUsd: "0.5",
            costPerSurvivingUsd: "1",
          },
        ])}
      />,
    );
    const section = screen.getByRole("region", {
      name: "Which agent work survives?",
    });
    expect(within(section).getByText(/over the last 30 days/)).toBeVisible();
    // Two merged, one unmodified, one reverted: in the figures and in each
    // of the three tables with rows. $1.00 over two merged, and over the
    // one survivor (both are settled).
    expect(within(section).getAllByText("1 of 2 (50 %)")).toHaveLength(8);
    expect(within(section).getAllByText("$0.50")).toHaveLength(4);
    expect(within(section).getAllByText("$1.00")).toHaveLength(4);
    const recent = within(section).getByRole("table", {
      name: "Recent merged pull requests",
    });
    expect(within(recent).getByText("acme/shop#43")).toBeVisible();
    expect(within(recent).getByText("Reverted")).toBeVisible();
    expect(
      within(section).getByRole("table", { name: "PR outcomes by agent" }),
    ).toBeVisible();
    // 24 of 160 added lines in the figure, and each row's own rate.
    expect(within(section).getAllByText("15 %")).toHaveLength(4);
    // No row by person: the table says so instead.
    expect(
      within(section).queryByRole("table", { name: "PR outcomes by person" }),
    ).toBeNull();
    expect(
      within(section).getByText("No merged PRs to break down this way."),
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
        insights={insights([])}
      />,
    );
    expect(
      screen.getByText("None has survived its churn window yet."),
    ).toBeVisible();
  });
});

describe("local runs", () => {
  test("a local run shows the PR its branch merged as", () => {
    const run: LocalRunDto = {
      id: "local-1",
      run: "f".repeat(32),
      project: "desk",
      projectBound: true,
      machine: "a".repeat(32),
      host: "claude-code",
      person: "Owner",
      mine: true,
      startedAt: "2026-11-20T10:00:00.000Z",
      lastAt: "2026-11-20T10:05:00.000Z",
      steps: [],
      actions: { allowed: 1, denied: 0, other: 0 },
      usage: null,
      outcome: outcome(),
    };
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
