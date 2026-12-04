import { render, screen, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import type {
  OverviewDashboardDto,
  StuckRunDto,
} from "@/contracts/v1/dashboard";
import { OverviewDashboard, stuckText } from "./dashboard";

const base = "/app/acme/development";
const runId = "6a1f9c1e-62d4-4d8e-9f0f-1b2c3d4e5f60";
const digest = "0123456789abcdef0123456789abcdef";
const minutesAgo = (n: number) =>
  new Date(Date.now() - n * 60_000).toISOString();

const empty: OverviewDashboardDto = {
  spendToday: {
    since: "2026-11-28T00:00:00.000Z",
    costUsd: null,
    estimatedCostUsd: null,
    unpricedTokens: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    measuredThrough: null,
  },
  costPerSurvivingPr: { range: "30d", costUsd: null, merged: 0, surviving: 0 },
  activeRuns: { total: 0, idle: 0 },
  stuckRuns: { total: 0, runs: [] },
  stoppedRuns: { total: 0, runs: [] },
  conflicts: [],
};

const stuck = (overrides: Partial<StuckRunDto> = {}): StuckRunDto => ({
  run: "acme/app/feat-loop",
  runId,
  reasons: ["guard"],
  guard: "no-repeats",
  since: minutesAgo(3),
  ...overrides,
});

const busy: OverviewDashboardDto = {
  spendToday: {
    since: "2026-11-28T00:00:00.000Z",
    costUsd: "12.5",
    estimatedCostUsd: null,
    unpricedTokens: 0,
    tokens: { input: 40_000, output: 1_200, cacheRead: 0, cacheCreation: 0 },
    measuredThrough: minutesAgo(1),
  },
  costPerSurvivingPr: {
    range: "30d",
    costUsd: "3.2",
    merged: 4,
    surviving: 3,
  },
  activeRuns: { total: 5, idle: 2 },
  stuckRuns: {
    total: 12,
    runs: [
      stuck(),
      stuck({
        run: digest,
        runId: null,
        reasons: ["idle"],
        guard: null,
        since: null,
      }),
    ],
  },
  stoppedRuns: {
    total: 1,
    runs: [
      {
        run: "acme/app/feat-stop",
        runId,
        stop: {
          at: minutesAgo(10),
          by: { kind: "guard", guard: "stop-repeats" },
          reason: "guard stop-repeats: outbox ran 3 times",
        },
      },
    ],
  },
  conflicts: [{ runs: ["acme/app/feat-a", digest], paths: 3 }],
};

const tile = (name: string) =>
  screen
    .getAllByRole("link")
    .find((link) => link.getAttribute("data-tile") === name)!;

describe("the overview dashboard", () => {
  test("each tile shows its figure and leads to the page it comes from", () => {
    render(<OverviewDashboard base={base} dashboard={busy} />);
    expect(tile("spend")).toHaveAttribute("href", `${base}/insights`);
    expect(within(tile("spend")).getByText("$12.50")).toBeVisible();
    expect(within(tile("spend")).getByText(/41\.2K tokens/)).toBeVisible();
    expect(within(tile("cost-per-pr")).getByText("$3.20")).toBeVisible();
    expect(
      within(tile("cost-per-pr")).getByText(/3 of 4 merged PRs survived/),
    ).toBeVisible();
    expect(tile("active")).toHaveAttribute(
      "href",
      `${base}/activity?view=live`,
    );
    expect(within(tile("active")).getByText("5")).toBeVisible();
    expect(within(tile("active")).getByText("2 idle now.")).toBeVisible();
    expect(within(tile("stuck")).getByText("12")).toBeVisible();
    expect(within(tile("stuck")).getByText("Needs a look")).toBeVisible();
    expect(tile("stopped")).toHaveAttribute(
      "href",
      `${base}/activity?view=runs`,
    );
    expect(within(tile("stopped")).getByText("Calls denied")).toBeVisible();
    expect(within(tile("conflicts")).getByText("Overlapping")).toBeVisible();
  });

  test("lists the runs that need a look, linking connected ones, and how many more", () => {
    render(<OverviewDashboard base={base} dashboard={busy} />);
    const stuckList = screen.getByRole("region", { name: "Stuck runs" });
    const items = within(stuckList).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(
      within(items[0]!).getByRole("link", { name: "acme/app/feat-loop" }),
    ).toHaveAttribute("href", `${base}/activity/runs/${runId}`);
    expect(
      within(items[0]!).getByText("loop guard no-repeats denied a call"),
    ).toBeVisible();
    // A run known only by its digest is named by it, shortened, with no link.
    expect(within(items[1]!).queryByRole("link")).toBeNull();
    expect(
      within(items[1]!).getByText(`run ${digest.slice(0, 12)}`),
    ).toBeVisible();
    expect(within(stuckList).getByText("and 10 more runs")).toBeVisible();

    const stopped = screen.getByRole("region", { name: "Stopped runs" });
    expect(
      within(stopped).getByText(
        "by loop guard stop-repeats: guard stop-repeats: outbox ran 3 times",
      ),
    ).toBeVisible();
    const conflicts = screen.getByRole("region", { name: "Conflicts" });
    expect(
      within(conflicts).getByText(
        `acme/app/feat-a and run ${digest.slice(0, 12)}`,
      ),
    ).toBeVisible();
    expect(within(conflicts).getByText("3 shared files")).toBeVisible();
  });

  test("a quiet environment reads as such, with no lists and no badges", () => {
    render(<OverviewDashboard base={base} dashboard={empty} />);
    expect(within(tile("spend")).getByText("—")).toBeVisible();
    expect(
      within(tile("active")).getByText("No session is working now."),
    ).toBeVisible();
    expect(screen.queryByText("Needs a look")).toBeNull();
    expect(screen.queryByRole("region")).toBeNull();
  });

  test("a run stuck both ways says both", () => {
    expect(stuckText(stuck({ reasons: ["idle", "guard"] }))).toBe(
      "idle · loop guard no-repeats denied a call",
    );
  });
});
