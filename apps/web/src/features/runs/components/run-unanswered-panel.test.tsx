import { render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { RunUnansweredPanel } from "./run-unanswered-panel";

const call = {
  tool: "outbox",
  operation: "publish",
  entries: ["two-runs", "daily"],
  at: "2031-01-01T00:00:00.000Z",
  receivedAt: "2026-12-12T10:00:00.000Z",
};

test("a run whose machine told none shows no panel", () => {
  const { container } = render(<RunUnansweredPanel unanswered={null} />);
  expect(container).toBeEmptyDOMElement();
});

test("names the calls, what they went past and both clocks, as the machine's own report", () => {
  render(
    <RunUnansweredPanel
      unanswered={{ total: 60, calls: [call, { ...call, entries: [] }] }}
    />,
  );
  expect(screen.getAllByText("outbox.publish")).toHaveLength(2);
  expect(screen.getByText("Not counted by two-runs, daily")).toBeVisible();
  expect(screen.getByText(/stopped or its agent paused/)).toBeVisible();
  expect(screen.getByText("60 calls, the last 2 received shown")).toBeVisible();
  expect(screen.getByText(/Nodrail didn't verify them/)).toHaveTextContent(
    "A call missing here may still have gone ahead.",
  );
  expect(screen.getAllByText(/by the machine's clock/)[0]).toHaveTextContent(
    "received",
  );
});
