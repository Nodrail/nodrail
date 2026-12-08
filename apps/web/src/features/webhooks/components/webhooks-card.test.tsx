import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { WebhookListDto } from "@/contracts/v1/webhooks";
import { useModalDialogs } from "../../../../test/dialogs";
import { WebhooksCard } from "./webhooks-card";

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  remove: vi.fn(() => Promise.resolve({ status: "ok" as const })),
  test: vi.fn(() => Promise.resolve({ status: "ok" as const })),
}));

vi.mock("../actions", () => ({
  createWebhookAction: mocks.create,
  deleteWebhookAction: mocks.remove,
  testWebhookAction: mocks.test,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

const id = "6f1c3c1e-6c55-4c9b-9a65-0d1f0c5b8a10";
const now = new Date().toISOString();
const list: WebhookListDto = {
  configured: true,
  endpoints: [
    {
      id,
      name: "ops-alerts",
      url: "https://hooks.example.com/nodrail",
      secretHint: "AbCd",
      createdBy: "Ada",
      createdAt: now,
      deliveries: [
        {
          id: "7f1c3c1e-6c55-4c9b-9a65-0d1f0c5b8a10",
          type: "gate.held",
          state: "failed",
          attempts: 5,
          lastError: "http_500",
          createdAt: now,
          deliveredAt: null,
          nextAttemptAt: null,
        },
        {
          id: "8f1c3c1e-6c55-4c9b-9a65-0d1f0c5b8a10",
          type: "webhook.test",
          state: "delivered",
          attempts: 1,
          lastError: null,
          createdAt: now,
          deliveredAt: now,
          nextAttemptAt: null,
        },
      ],
    },
  ],
};

useModalDialogs();

beforeEach(() => {
  mocks.create.mockReset();
  mocks.remove.mockClear();
  mocks.test.mockClear();
});

describe("WebhooksCard", () => {
  test("lists each webhook with its secret hint and last deliveries", () => {
    render(<WebhooksCard workspace="acme" list={list} />);
    const table = screen.getByRole("table", { name: "Webhooks" });
    expect(within(table).getByText("ops-alerts")).toBeTruthy();
    // The row's whole line, compared exactly: its URL and the secret's
    // last four.
    const line = "https://hooks.example.com/nodrail · secret …AbCd";
    expect(
      within(table).getByText(
        (_, element) =>
          element?.tagName === "SMALL" && element.textContent === line,
      ),
    ).toBeTruthy();
    const deliveries = within(table).getByRole("list", {
      name: "Last deliveries to ops-alerts",
    });
    expect(within(deliveries).getByText("Failed")).toBeTruthy();
    expect(within(deliveries).getByText(/http_500/)).toBeTruthy();
    expect(within(deliveries).getByText("Delivered")).toBeTruthy();
  });

  test("sends a test event from the row's menu", async () => {
    const user = userEvent.setup();
    render(<WebhooksCard workspace="acme" list={list} />);
    await user.click(
      screen.getByRole("button", { name: /Actions for ops-alerts/ }),
    );
    await user.click(
      await screen.findByRole("menuitem", { name: /Send test event/ }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Send a test event to “ops-alerts”?",
    });
    await user.click(
      within(dialog).getByRole("button", { name: "Send test event" }),
    );
    expect(mocks.test).toHaveBeenCalledWith("acme", id);
  });

  test("shows the signing secret once, after adding", async () => {
    const user = userEvent.setup();
    mocks.create.mockResolvedValue({
      status: "ok",
      data: { endpoint: list.endpoints[0], secret: "whsec_shown-once" },
    });
    render(<WebhooksCard workspace="acme" list={{ ...list, endpoints: [] }} />);
    expect(screen.getByText("No webhooks yet")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Add webhook" }));
    await user.type(screen.getByLabelText("Name"), "ops-alerts");
    await user.type(
      screen.getByLabelText("URL"),
      "https://hooks.example.com/x",
    );
    const dialog = screen.getByRole("dialog", { name: "Add a webhook" });
    await user.click(
      within(dialog).getByRole("button", { name: "Add webhook" }),
    );
    expect(await screen.findByText("whsec_shown-once")).toBeTruthy();
    expect(mocks.create).toHaveBeenCalledOnce();
  });

  test("says what a deployment without a sealing key needs", () => {
    render(
      <WebhooksCard
        workspace="acme"
        list={{ endpoints: [], configured: false }}
      />,
    );
    expect(screen.getByText(/can't sign webhooks/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add webhook" })).toBeNull();
  });
});
