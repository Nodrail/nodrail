import { render, screen, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import type { TelemetryBudgetStandingDto } from "@/contracts/v1/telemetry-budgets";
import { TelemetryBudgets, usedLabel, windowLabel } from "./telemetry-budgets";

const spend: TelemetryBudgetStandingDto = {
  id: "run-spend",
  name: "Run spend",
  unit: "usd_cents",
  used: 2013,
  limit: 2000,
  state: "exhausted",
  window: { per: "run", across: "run", endsAt: null },
  measuredThrough: "2026-11-28T10:00:00.000Z",
  scope: "github.com/acme/app/feature",
};
const tokens: TelemetryBudgetStandingDto = {
  id: "opus-output",
  name: "Opus output per person per day",
  unit: "tokens",
  used: 500_000,
  limit: 2_000_000,
  state: "ok",
  window: {
    per: "day",
    across: "person",
    endsAt: "2026-11-28T23:00:00.000Z",
  },
  measuredThrough: null,
  scope: null,
};

describe("TelemetryBudgets", () => {
  test("shows each window's standing: used of limit, state and how fresh", () => {
    render(<TelemetryBudgets standings={[spend, tokens]} />);
    const region = screen.getByRole("region", { name: "Telemetry budgets" });
    expect(region).toHaveTextContent("Measured spend · stops further work");
    expect(region).toHaveTextContent("about a minute behind");
    const rows = within(
      screen.getByRole("table", { name: "Telemetry budget standing" }),
    ).getAllByRole("row");
    expect(rows).toHaveLength(3);
    expect(rows[1]).toHaveTextContent("Run spendrun-spend");
    expect(rows[1]).toHaveTextContent(
      "Per run, each rungithub.com/acme/app/feature",
    );
    expect(rows[1]).toHaveTextContent("$20.13 of $20.00 (100 %)");
    expect(rows[1]).toHaveTextContent("Used up · work denied");
    expect(within(rows[1]!).getByText("Used up · work denied")).toHaveAttribute(
      "data-tone",
      "danger",
    );
    expect(rows[2]).toHaveTextContent("Per day, each person");
    expect(rows[2]).toHaveTextContent(
      "500,000 tokens of 2,000,000 tokens (25 %)",
    );
    expect(rows[2]).toHaveTextContent("Within budget");
    expect(rows[2]).toHaveTextContent("Nothing measured yet");
  });

  test("a lever's standing warns", () => {
    render(
      <TelemetryBudgets
        standings={[
          {
            ...spend,
            used: 1200,
            state: "lever",
            lever: { model: "claude-opus-*", atPercent: 50 },
          },
        ]}
      />,
    );
    expect(
      screen.getByText("Past 50 % · subagents on claude-opus-* denied"),
    ).toHaveAttribute("data-tone", "warning");
  });

  test("a spend budget held by unpriced usage says so", () => {
    render(
      <TelemetryBudgets
        standings={[{ ...spend, used: 512, unpricedTokens: 1_000_000 }]}
      />,
    );
    expect(
      screen.getByText("1,000,000 tokens unpriced · work denied"),
    ).toHaveAttribute("data-tone", "danger");
  });

  test("says why there is nothing to show to someone who can't see the windows", () => {
    render(<TelemetryBudgets standings={[]} />);
    expect(screen.queryByRole("table")).toBeNull();
    expect(
      screen.getByText(/Only admins and policy managers see/),
    ).toBeInTheDocument();
  });

  test("labels", () => {
    expect(windowLabel(tokens)).toBe("Per day, each person");
    expect(
      windowLabel({
        ...tokens,
        window: { per: "day", across: "environment", endsAt: null },
      }),
    ).toBe("Per day, the environment");
    expect(usedLabel({ ...spend, used: 0 })).toBe("$0.00 of $20.00 (0 %)");
  });
});
