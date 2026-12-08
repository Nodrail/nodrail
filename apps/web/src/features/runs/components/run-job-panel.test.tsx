import { render, screen, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import type { RunJobDto } from "@/contracts/v1/job-runs";
import type { RunSummaryDto } from "@/contracts/v1/runs";
import { RunJobPanel } from "./run-job-panel";
import { RunsTable } from "./runs-table";

const job: RunJobDto = {
  name: "fix-issue",
  trigger: "github",
  outcome: "succeeded",
  attempts: [
    {
      invocation: "0a1b2c3d",
      attempt: 2,
      trigger: "github",
      runner: "github-actions",
      startedAt: "2026-12-01T10:05:00.000Z",
      finishedAt: "2026-12-01T10:20:00.000Z",
      outcome: "succeeded",
      exitCode: 0,
      outcomeBasis: "hint",
      github: {
        repository: "acme/app",
        runId: "9001",
        runAttempt: 2,
        url: "https://github.com/acme/app/actions/runs/9001/attempts/2",
      },
    },
    {
      invocation: "0a1b2c3d",
      attempt: 1,
      trigger: "github",
      runner: "github-actions",
      startedAt: "2026-12-01T10:00:00.000Z",
      finishedAt: null,
      outcome: "unknown",
      exitCode: null,
      outcomeBasis: null,
      github: null,
    },
  ],
};

const summary = (overrides: Partial<RunSummaryDto>): RunSummaryDto => ({
  id: "run-1",
  key: "job:fix-issue:ENG-7",
  keys: {},
  installationName: "bot-dev",
  agentKey: "bot",
  createdAt: "2026-12-01T10:00:00.000Z",
  lastActivityAt: "2026-12-01T10:20:00.000Z",
  steps: 0,
  actions: 3,
  held: 0,
  agents: [],
  holding: null,
  status: "succeeded",
  usage: null,
  stop: null,
  active: null,
  outcome: null,
  job,
  ...overrides,
});

describe("a job's run", () => {
  test("shows what started it, how it stands, and each attempt with its exit code and GitHub run", () => {
    render(<RunJobPanel job={job} />);
    const panel = screen.getByRole("region", { name: "Job" });
    expect(panel).toHaveTextContent("Job fix-issue");
    expect(panel).toHaveTextContent("A GitHub event");
    const attempts = within(
      screen.getByRole("list", { name: "Attempts" }),
    ).getAllByRole("listitem");
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toHaveTextContent("Attempt 2 · 0a1b2c3d");
    expect(within(attempts[0]!).getByText("Succeeded")).toHaveAttribute(
      "data-tone",
      "success",
    );
    expect(attempts[0]).toHaveTextContent("exit code 0");
    expect(attempts[0]).toHaveTextContent(
      "Succeeded as that job reported it, which agrees with GitHub's result",
    );
    expect(
      within(attempts[0]!).getByRole("link", {
        name: /GitHub Actions run 9001/,
      }),
    ).toHaveAttribute(
      "href",
      "https://github.com/acme/app/actions/runs/9001/attempts/2",
    );
    expect(attempts[1]).toHaveTextContent("Unknown: its runner stopped");
    expect(attempts[1]).not.toHaveTextContent("exit code");
    expect(within(attempts[1]!).queryByRole("link")).toBeNull();
  });

  test("a run that isn't a job's shows nothing", () => {
    const { container } = render(<RunJobPanel job={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  test("the runs list has each run's job, linking to its runs, and its attempt", () => {
    render(
      <RunsTable
        base="/app/acme/development"
        runs={[
          summary({}),
          summary({ id: "run-2", key: "feat/b", status: "idle", job: null }),
          summary({
            id: "run-3",
            status: "running",
            job: { ...job, outcome: null },
          }),
        ]}
      />,
    );
    const [first, second, third] = screen.getAllByRole("row").slice(1);
    expect(within(third!).getByText("Job running")).toBeVisible();
    const link = within(first!).getByRole("link", {
      name: "Runs of job fix-issue",
    });
    expect(link.getAttribute("href")).toContain("job=fix-issue");
    expect(link.getAttribute("href")).toContain("view=runs");
    expect(first).toHaveTextContent("attempt 2");
    expect(
      within(screen.getAllByRole("row")[1]!).queryByText("Job running"),
    ).toBeNull();
    expect(within(first!).getAllByText("Succeeded").length).toBeGreaterThan(0);
    expect(
      within(second!).queryByRole("link", { name: /Runs of job/ }),
    ).toBeNull();
  });
});
