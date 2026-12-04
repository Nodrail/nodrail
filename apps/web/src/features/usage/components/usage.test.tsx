import { render, screen, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import type { LocalRunDto } from "@/contracts/v1/reporting";
import type { RunSummaryDto } from "@/contracts/v1/runs";
import {
  MEASURED_USAGE_LABEL,
  REPORTED_USAGE_LABEL,
  spendRangeFor,
  type RunUsageDto,
  type SpendBreakdownDto,
} from "@/contracts/v1/usage";
import { reportWindows } from "@/contracts/v1/reports";
import { RunItem } from "@/features/reporting/components/local-run-item";
import { localRun as baseLocalRun } from "../../../../tests/support/local-run-fixture";
import { RunsTable } from "@/features/runs/components/runs-table";
import { usageLabel, usdLabel } from "../presentation";
import { RunUsagePanel } from "./run-usage-panel";
import { SpendInsight, totalUsd } from "./spend-insight";

const tokens = (input = 0, output = 0, cacheRead = 0, cacheCreation = 0) => ({
  input,
  output,
  cacheRead,
  cacheCreation,
});

const usage: RunUsageDto = {
  source: "telemetry",
  costUsd: "0.0504",
  tokens: tokens(1600, 970, 35000, 2000),
  byModel: [
    { model: "claude-haiku-4-5", costUsd: "0.0004", tokens: tokens(100, 20) },
    {
      model: "claude-opus-4-5",
      costUsd: "0.0425",
      tokens: tokens(1200, 800, 30000, 2000),
    },
  ],
  byScope: {
    main: tokens(1200, 800, 30000, 2000),
    subagent: tokens(300, 150, 5000),
    auxiliary: tokens(),
  },
  measuredThrough: "2026-11-20T10:00:00.000Z",
};

describe("presentation", () => {
  test("USD never reads as free below a cent, and tokens are compact", () => {
    expect(usdLabel("0.0504")).toBe("$0.05");
    expect(usdLabel("0.0042")).toBe("$0.0042");
    expect(usdLabel("12.5")).toBe("$12.50");
    expect(usdLabel("0")).toBe("$0.00");
    expect(usdLabel(null)).toBeNull();
    expect(usageLabel(usage)).toBe("$0.05 · 39.6K tokens");
    expect(usageLabel({ costUsd: null, tokens: tokens(1) })).toBe("1 token");
    expect(usageLabel({ costUsd: null, tokens: tokens() })).toBe("None");
  });
});

describe("run usage", () => {
  test("cost, tokens by type, models and agents, labelled as measured", () => {
    render(<RunUsagePanel usage={usage} />);
    const panel = screen.getByRole("region", { name: "Measured usage" });
    expect(
      within(panel).getByText(new RegExp(MEASURED_USAGE_LABEL)),
    ).toBeVisible();
    expect(within(panel).getByText("$0.05")).toBeVisible();
    expect(within(panel).getByText("35K tokens")).toBeVisible();
    const models = within(panel).getByRole("table", { name: "Usage by model" });
    expect(
      within(models)
        .getAllByRole("row")
        .slice(1)
        .map((row) => within(row).getAllByRole("cell")[0]!.textContent),
    ).toEqual(["claude-haiku-4-5", "claude-opus-4-5"]);
    const agents = within(panel).getByRole("table", {
      name: "Tokens by agent",
    });
    // Only the agents that used tokens.
    expect(within(agents).getAllByRole("row")).toHaveLength(3);
    expect(within(agents).getByText("Subagents")).toBeVisible();
  });

  test("without telemetry, says how it arrives", () => {
    render(<RunUsagePanel usage={null} />);
    expect(screen.getByText(/No telemetry from this run/)).toBeVisible();
  });

  test("tokens only, as Codex measures them", () => {
    render(
      <RunUsagePanel
        usage={{ ...usage, costUsd: null, byModel: [], measuredThrough: null }}
      />,
    );
    expect(screen.getByText("Not measured (tokens only)")).toBeVisible();
  });
});

const run = (overrides: Partial<RunSummaryDto> = {}): RunSummaryDto => ({
  id: "run-1",
  key: "feat-usage",
  issueKey: null,
  installationName: "laptop",
  agentKey: "bot",
  createdAt: new Date().toISOString(),
  lastActivityAt: new Date().toISOString(),
  steps: 0,
  actions: 1,
  held: 0,
  agents: [],
  holding: null,
  status: "idle",
  usage,
  stop: null,
  active: null,
  outcome: null,
  ...overrides,
});

test("the runs list shows each run's measured usage", () => {
  render(
    <RunsTable
      base="/app/w/dev"
      runs={[run(), run({ id: "run-2", key: "quiet", usage: null })]}
    />,
  );
  const [measured, quiet] = screen
    .getAllByRole("row")
    .filter((row) => row.getAttribute("data-slot") === "run-row");
  expect(within(measured!).getByText("$0.05 · 39.6K tokens")).toBeVisible();
  expect(within(measured!).getByText(MEASURED_USAGE_LABEL)).toBeVisible();
  expect(within(quiet!).queryByText(MEASURED_USAGE_LABEL)).toBeNull();
  expect(
    screen.getByRole("columnheader", { name: "Measured usage" }),
  ).toBeVisible();
});

test("the runs list shows the issue each run works on, linking to its runs", () => {
  render(
    <RunsTable
      base="/app/w/dev"
      runs={[run({ issueKey: "ENG-7" }), run({ id: "run-2", key: "quiet" })]}
    />,
  );
  const [issued, none] = screen
    .getAllByRole("row")
    .filter((row) => row.getAttribute("data-slot") === "run-row");
  expect(
    within(issued!).getByRole("link", { name: "Runs on issue ENG-7" }),
  ).toHaveAttribute("href", "/app/w/dev/activity?view=runs&issue=ENG-7");
  expect(
    within(none!).queryByRole("link", { name: /Runs on issue/ }),
  ).toBeNull();
  expect(screen.getByRole("columnheader", { name: "Issue" })).toBeVisible();
});

const localRun = (overrides: Partial<LocalRunDto> = {}) =>
  baseLocalRun({ usage, ...overrides });

describe("local runs", () => {
  test("measured and agent-reported figures, each labelled", () => {
    render(<RunItem run={localRun()} />);
    expect(
      screen.getByText(`${MEASURED_USAGE_LABEL}: $0.05 · 39.6K tokens`),
    ).toBeVisible();
    expect(
      screen.getByText(
        new RegExp(
          `\\$0\\.04 · 1\\.2K tokens \\(${REPORTED_USAGE_LABEL.toLowerCase()}\\)`,
        ),
      ),
    ).toBeVisible();
  });

  test("a run whose sessions sent no telemetry says so", () => {
    render(
      <RunItem
        run={localRun({
          usage: null,
          steps: [{ ...localRun().steps[0]!, tokens: null, usd: null }],
        })}
      />,
    );
    expect(
      screen.getByText(/none received for this run's sessions/),
    ).toBeVisible();
    expect(screen.queryByText(/agent-reported/)).toBeNull();
  });
});

const breakdown = (
  by: SpendBreakdownDto["by"],
  rows: SpendBreakdownDto["rows"],
): SpendBreakdownDto => ({ range: "7d", by, rows });

describe("spend insight", () => {
  test("by model, person, repo and agent, with the total", () => {
    const rows = [
      {
        key: "claude-opus-4-5",
        label: "claude-opus-4-5",
        costUsd: "0.0425",
        tokens: tokens(1200, 800),
      },
      {
        key: "gpt-5.1-codex",
        label: "gpt-5.1-codex",
        costUsd: null,
        tokens: tokens(3000, 1200, 6000),
      },
    ];
    render(
      <SpendInsight
        range="7d"
        spend={{
          model: breakdown("model", rows),
          person: breakdown("person", [
            { ...rows[0]!, key: "u", label: "Owner" },
          ]),
          project: breakdown("project", []),
          agent: breakdown("agent", [{ ...rows[0]!, key: "a", label: "bot" }]),
          issue: breakdown("issue", [
            { ...rows[0]!, key: "ENG-7", label: "ENG-7" },
          ]),
        }}
      />,
    );
    const section = screen.getByRole("region", {
      name: "What does agent work cost?",
    });
    expect(within(section).getByText(/over the last 7 days/)).toBeVisible();
    expect(within(section).getAllByText("$0.04").length).toBeGreaterThan(0);
    expect(
      within(section).getByRole("table", { name: "Spend by model" }),
    ).toBeVisible();
    expect(within(section).getByText("Owner")).toBeVisible();
    expect(within(section).getByText("bot")).toBeVisible();
    expect(
      within(section).getByRole("table", { name: "Spend by issue" }),
    ).toBeVisible();
    expect(within(section).getByText("ENG-7")).toBeVisible();
    expect(
      within(section).getByText("Nothing measured in this window."),
    ).toBeVisible();
    expect(within(section).getByText("—")).toBeVisible();
  });

  test("the total is added exactly, as decimals", () => {
    const row = (key: string, costUsd: string | null) => ({
      key,
      label: key,
      costUsd,
      tokens: tokens(),
    });
    expect(totalUsd([row("a", "0.1"), row("b", "0.2")])).toBe("0.3");
    expect(
      totalUsd([row("a", "0.0000000001"), row("b", null), row("c", "2.5")]),
    ).toBe("2.5000000001");
    expect(totalUsd([row("a", null)])).toBeNull();
  });

  test("every Insights window has its own spend range, day for day", () => {
    expect(reportWindows.map(spendRangeFor)).toEqual(["7d", "30d", "90d"]);
    const empty = breakdown("model", []);
    render(
      <SpendInsight
        range="90d"
        spend={{
          model: empty,
          person: empty,
          project: empty,
          agent: empty,
          issue: empty,
        }}
      />,
    );
    expect(screen.getByText(/over the last 90 days/)).toBeVisible();
  });

  test("nothing measured: a dash and why", () => {
    const empty = breakdown("model", []);
    render(
      <SpendInsight
        range="30d"
        spend={{
          model: empty,
          person: empty,
          project: empty,
          agent: empty,
          issue: empty,
        }}
      />,
    );
    expect(
      screen.getByText("No telemetry arrived in this window."),
    ).toBeVisible();
    expect(
      screen.getAllByText("Nothing measured in this window."),
    ).toHaveLength(5);
  });
});
