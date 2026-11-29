import { render, screen, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import type {
  ActiveRunsDto,
  RunActivityDto,
} from "@/contracts/v1/coordination";
import { ActiveRuns } from "./components/active-runs";
import { RunActivityPanel } from "./components/run-activity-panel";
import { activityText, runLabel } from "./presentation";

const now = Date.now();
const activity = (overrides: Partial<RunActivityDto> = {}): RunActivityDto => ({
  sessions: 1,
  lastCallAt: new Date(now - 5 * 60_000).toISOString(),
  idle: false,
  leaseExpiresAt: new Date(now + 10 * 60_000).toISOString(),
  ...overrides,
});
const digest = "0123456789abcdef0123456789abcdef";

const active: ActiveRunsDto = {
  runs: [
    {
      run: "acme/app/feat-a",
      runId: "6a1f9c1e-62d4-4d8e-9f0f-1b2c3d4e5f60",
      project: "app",
      person: "Ada",
      activity: activity({ sessions: 2 }),
      overlaps: 1,
    },
    {
      run: digest,
      runId: null,
      project: null,
      person: null,
      activity: activity({ idle: true, lastCallAt: null }),
      overlaps: 0,
    },
  ],
  conflicts: [{ runs: ["acme/app/feat-a", digest], paths: 3 }],
  mergeOrder: [digest, "acme/app/feat-a"],
};

describe("the Live view", () => {
  test("lists each active run with its activity, overlaps, conflicts and merge order", () => {
    render(<ActiveRuns active={active} base="/app/w/dev" />);
    const table = screen.getByRole("table", { name: "Active runs" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(2);
    expect(
      within(rows[0]!).getByRole("link", { name: "acme/app/feat-a" }),
    ).toHaveAttribute(
      "href",
      "/app/w/dev/activity/runs/6a1f9c1e-62d4-4d8e-9f0f-1b2c3d4e5f60",
    );
    expect(within(rows[0]!).getByText("app · Ada")).toBeVisible();
    expect(within(rows[0]!).getByText("Active")).toBeVisible();
    expect(within(rows[0]!).getByText(/2 sessions/)).toBeVisible();
    expect(within(rows[0]!).getByText("1 run")).toBeVisible();
    // A run with no connected run yet is named by its digest, shortened.
    expect(within(rows[1]!).queryByRole("link")).toBeNull();
    expect(within(rows[1]!).getByText("run 0123456789ab")).toBeVisible();
    expect(within(rows[1]!).getByText("Idle")).toBeVisible();
    expect(within(rows[1]!).getByText(/no tool call yet/)).toBeVisible();
    expect(within(rows[1]!).getByText("None")).toBeVisible();
    expect(
      within(screen.getByRole("list", { name: "Conflicts" })).getByRole(
        "listitem",
      ),
    ).toHaveTextContent(
      "acme/app/feat-a and run 0123456789ab changed 3 of the same files",
    );
    expect(
      within(screen.getByRole("list", { name: "Suggested merge order" }))
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["run 0123456789ab", "acme/app/feat-a"]);
    expect(screen.getByText(/no path leaves a machine/)).toBeVisible();
  });

  test("says when no two runs touched the same file", () => {
    render(
      <ActiveRuns
        active={{ ...active, conflicts: [], runs: active.runs.slice(0, 1) }}
        base="/app/w/dev"
      />,
    );
    expect(
      screen.getByText("No two active runs touched the same file."),
    ).toBeVisible();
    expect(screen.getByText("1 active run.", { exact: false })).toBeVisible();
  });

  test("with no active run, says how a run becomes active", () => {
    render(
      <ActiveRuns
        active={{ runs: [], conflicts: [], mergeOrder: [] }}
        base="/app/w/dev"
      />,
    );
    expect(screen.getByText("No active runs")).toBeVisible();
    expect(screen.queryByRole("table")).toBeNull();
  });

  test("words", () => {
    expect(activityText(activity({ sessions: 1 }), now)).toBe(
      "1 session · last tool call 5 min ago",
    );
    expect(runLabel("feat/x")).toBe("feat/x");
  });
});

describe("a run's Live panel", () => {
  test("shows its sessions now", () => {
    render(<RunActivityPanel activity={activity({ idle: true })} />);
    expect(screen.getByText("Idle")).toBeVisible();
    expect(screen.getByText("Sessions").nextSibling).toHaveTextContent("1");
    expect(screen.getByText("Last tool call").nextSibling).toHaveTextContent(
      /ago/,
    );
  });

  test("says when no session works in the run", () => {
    render(<RunActivityPanel activity={null} />);
    expect(
      screen.getByText("No session is working in this run now."),
    ).toBeVisible();
  });
});
