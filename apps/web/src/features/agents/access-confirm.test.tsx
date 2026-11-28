import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test, vi } from "vitest";
import { useModalDialogs } from "../../../test/dialogs";
import { ToastProvider } from "@/components/app/toast";
import { AccessControl } from "./components/access-control";

const actions = vi.hoisted(() => ({
  pauseAgentAction: vi.fn(),
  resumeAgentAction: vi.fn(),
}));
vi.mock("./actions", () => actions);

useModalDialogs();

const agent = (status: "active" | "paused") => ({
  key: "support",
  project: null,
  entryAgent: null,
  installations: [],
  access: {
    status,
    pausedAt: null,
    pausedBy: null,
    pauseReason: status === "paused" ? "rotating keys" : null,
  },
});

const show = (status: "active" | "paused") =>
  render(
    <ToastProvider>
      <AccessControl
        workspace="acme"
        base="/app/acme/dev"
        agent={agent(status)}
      />
    </ToastProvider>,
  );

describe("pausing an agent", () => {
  test("takes an optional reason, which the hook's denials show", async () => {
    actions.pauseAgentAction.mockResolvedValue({
      status: "ok",
      message: "Agent paused.",
    });
    show("active");
    await userEvent.click(screen.getByRole("button", { name: "Pause" }));
    const dialog = screen.getByRole("dialog", { name: "Pause support?" });
    const reason = within(dialog).getByLabelText(/Reason/);
    expect(reason).not.toBeRequired();
    expect(reason).toHaveAccessibleDescription(
      "Denied calls show it, so whoever runs the agent knows why.",
    );
    await userEvent.type(reason, "rotating keys");
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Pause agent" }),
    );
    const [target, , data] = actions.pauseAgentAction.mock.calls[0] as [
      object,
      unknown,
      FormData,
    ];
    expect(target).toEqual({
      workspace: "acme",
      agentKey: "support",
      machine: false,
    });
    expect(data.get("reason")).toBe("rotating keys");
  });

  test("resuming asks for no reason", async () => {
    show("paused");
    await userEvent.click(screen.getByRole("button", { name: "Resume" }));
    const dialog = screen.getByRole("dialog", { name: "Resume support?" });
    expect(within(dialog).queryByLabelText(/Reason/)).toBeNull();
  });
});
