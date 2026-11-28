import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { useModalDialogs } from "../../../../test/dialogs";
import { ToastProvider } from "@/components/app/toast";
import type { RunSummaryDto } from "@/contracts/v1/runs";
import type { RunStopDto } from "@/contracts/v1/stops";
import { RunsTable } from "@/features/runs/components/runs-table";
import { RunStopControl } from "./run-stop-control";

const actions = vi.hoisted(() => ({
  stopRunAction: vi.fn(),
  resumeRunAction: vi.fn(),
}));
vi.mock("../actions", () => actions);

useModalDialogs();

beforeEach(() => {
  actions.stopRunAction.mockReset();
  actions.resumeRunAction.mockReset();
});

type Shown = { id: string; key: string; stop: RunStopDto | null };

const running: Shown = { id: "run-1", key: "fix-login", stop: null };
const stopped = {
  ...running,
  stop: {
    at: "2026-11-28T10:00:00.000Z",
    by: { kind: "guard" as const, guard: "no-repeats" },
    reason:
      "guard no-repeats: shell ran with the same input 5 times in a row (limit 5).",
  },
};

const show = (run: Shown, canManage = true) =>
  render(
    <ToastProvider>
      <RunStopControl
        workspace="acme"
        environment="development"
        run={run}
        canManage={canManage}
      />
    </ToastProvider>,
  );

describe("RunStopControl", () => {
  test("stopping asks for a reason, then sends it", async () => {
    actions.stopRunAction.mockResolvedValue({
      status: "ok",
      message: "Run stopped.",
    });
    show(running);
    const region = screen.getByRole("region", {
      name: "Stop or resume this run",
    });
    expect(region).toHaveTextContent(
      "Stopping this run denies every call in it",
    );
    await userEvent.click(screen.getByRole("button", { name: "Stop run" }));
    const dialog = screen.getByRole("dialog", { name: "Stop fix-login?" });
    const reason = within(dialog).getByLabelText("Reason");
    expect(reason).toBeRequired();
    expect(reason).toHaveAccessibleDescription(
      "The agent sees this in every denial.",
    );
    await userEvent.type(reason, "it loops on the same test");
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Stop run" }),
    );
    expect(actions.stopRunAction).toHaveBeenCalledOnce();
    const [target, , data] = actions.stopRunAction.mock.calls[0] as [
      object,
      unknown,
      FormData,
    ];
    expect(target).toEqual({
      workspace: "acme",
      environment: "development",
      runId: "run-1",
    });
    expect(data.get("reason")).toBe("it loops on the same test");
    expect(await screen.findByText("Run stopped.")).toBeInTheDocument();
  });

  test("a stopped run says who stopped it and why, and can be resumed", async () => {
    actions.resumeRunAction.mockResolvedValue({
      status: "ok",
      message: "Run resumed.",
    });
    show(stopped);
    expect(screen.getByText("Stopped")).toHaveAttribute("data-tone", "danger");
    expect(screen.getByText(/by loop guard no-repeats/)).toBeVisible();
    expect(screen.getByText(stopped.stop.reason)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Resume run" }));
    await userEvent.click(
      within(
        screen.getByRole("dialog", { name: "Resume fix-login?" }),
      ).getByRole("button", { name: "Resume run" }),
    );
    expect(actions.resumeRunAction).toHaveBeenCalledOnce();
    expect(await screen.findByText("Run resumed.")).toBeInTheDocument();
  });

  test("without agent management it only shows the state", () => {
    show(
      {
        ...stopped,
        stop: { ...stopped.stop, by: { kind: "person", name: "Ana Ruiz" } },
      },
      false,
    );
    expect(screen.getByText(/by Ana Ruiz/)).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
  });
});

const summary = (stop: RunSummaryDto["stop"]): RunSummaryDto => ({
  id: "run-1",
  key: "fix-login",
  installationName: "bot-dev",
  agentKey: "bot",
  createdAt: "2026-11-28T09:00:00.000Z",
  lastActivityAt: "2026-11-28T10:00:00.000Z",
  steps: 0,
  actions: 6,
  held: 0,
  agents: [],
  holding: null,
  status: "idle",
  usage: null,
  stop,
});

describe("the runs list", () => {
  test("marks a stopped run and who stopped it", () => {
    render(
      <RunsTable
        runs={[
          summary(stopped.stop),
          { ...summary(null), id: "run-2", key: "b" },
        ]}
        base="/app/acme/development"
      />,
    );
    const rows = screen.getAllByRole("row").slice(1);
    expect(within(rows[0]!).getByText("Stopped")).toHaveAttribute(
      "data-tone",
      "danger",
    );
    expect(
      within(rows[0]!).getByText("by loop guard no-repeats"),
    ).toBeVisible();
    expect(within(rows[1]!).getByText("Idle")).toBeVisible();
  });
});
