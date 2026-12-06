import { expect, test } from "vitest";
import * as projections from "@/app/api/v1/contracts/projections/route";
import { withWorkspace } from "@/server/db/context";
import { reportedAttribution } from "@/server/modules/reports/reported-attribution";
import { getScorecard } from "@/server/modules/reports/scorecard";
import {
  projectionInput,
  receiptAttributes,
  reviewer,
  without,
} from "../support/contract-fixtures";
import {
  json,
  postJson,
  PROJECT_ID,
  reportingToken,
  send,
  span,
} from "./reporting-world";
import { createWorkspace, useDatabase } from "./world";

useDatabase();

test("joins only the projected receipt of the latest finish in its exact source", async () => {
  const workspace = await createWorkspace();
  const token = await reportingToken(workspace, workspace.owner);
  expect(
    await postJson(
      projections.POST,
      "contracts/projections",
      token,
      projectionInput(),
    ),
  ).toMatchObject({ status: 200 });

  const at = Date.now() - 1000;
  const attrs = receiptAttributes();
  const finish = (state: "valid" | "invalid", occurredAt: number) =>
    span(
      "nodrail.run.event",
      {
        "nodrail.machine": attrs["nodrail.machine"],
        "nodrail.host": attrs["nodrail.host"],
        "nodrail.agent": attrs["nodrail.agent"],
        "nodrail.run": attrs["nodrail.run"],
        "nodrail.step": attrs["nodrail.step"],
        "nodrail.run.event": "step.finished",
        "nodrail.receipt.state": state,
        "nodrail.receipt.contract": reviewer.contract,
        ...(state === "valid" ? { "nodrail.verdict": "ship" } : {}),
      },
      occurredAt,
    );
  const options = {
    protocol: "otlp-http/json" as const,
    schema: "3",
    projectId: PROJECT_ID,
  };
  const report = async (
    spans: Parameters<typeof send>[1],
    projectId = PROJECT_ID,
  ) => {
    const result = await send(token, spans, { ...options, projectId });
    expect(result.status).toBe(200);
    expect(Number(json(result.bytes).partialSuccess?.rejectedSpans ?? 0)).toBe(
      0,
    );
  };
  const read = () =>
    withWorkspace(workspace.owner, workspace.id, (context) =>
      reportedAttribution(context, workspace.environmentId, 7),
    );
  const end = finish("valid", at);
  const receipt = span("nodrail.contract.event", attrs, at);
  await report([end, receipt, end, receipt]);
  // An unrelated project reports the same run and step identifiers.
  await report(
    [
      span(
        "nodrail.contract.event",
        {
          ...attrs,
          "nodrail.contract.payload": JSON.stringify({
            verdict: "ship",
            findings: { blocker: 0, major: 2 },
          }),
        },
        at,
      ),
    ],
    "be44685e-de3d-4c8f-a41a-726c4e92c600",
  );
  expect(await read()).toMatchObject([
    {
      agentId: `project:${PROJECT_ID}:reviewer`,
      verdict: "ship",
      attributes: { verdict: "ship", findings: { blocker: 0, major: 1 } },
    },
  ]);
  const scorecard = () =>
    withWorkspace(workspace.owner, workspace.id, (context) =>
      getScorecard(context, "development", {
        by: "agent",
        days: 7,
        field: "findings.major",
      }),
    );
  expect(await scorecard()).toMatchObject({
    fieldCoverage: { executions: 1, attributed: 1 },
    rows: [{ key: 1, agents: 1, executions: 1 }],
  });

  await report([
    finish("invalid", at + 1),
    span(
      "nodrail.contract.event",
      without(
        {
          ...attrs,
          "nodrail.contract.validation": "invalid",
          "nodrail.contract.issue_count": "1",
          "nodrail.contract.payload": "{}",
        },
        "nodrail.contract.findings",
      ),
      at + 1,
    ),
  ]);
  expect(await read()).toMatchObject([{ verdict: null, attributes: {} }]);
  expect(await scorecard()).toMatchObject({
    fieldCoverage: { executions: 1, attributed: 0 },
    rows: [],
  });
});

test("a report-only agent counts once across its runs, per project", async () => {
  const workspace = await createWorkspace();
  const token = await reportingToken(workspace, workspace.owner);
  const at = Date.now() - 1000;
  const attrs = receiptAttributes();
  const finish = (run: string, agent: string) =>
    span(
      "nodrail.run.event",
      {
        "nodrail.machine": attrs["nodrail.machine"],
        "nodrail.host": attrs["nodrail.host"],
        "nodrail.agent": agent,
        "nodrail.run": run,
        "nodrail.step": "step-1",
        "nodrail.run.event": "step.finished",
      },
      at,
    );
  const result = await send(
    token,
    [
      finish("a".repeat(32), "reviewer"),
      finish("b".repeat(32), "Reviewer"),
      finish("c".repeat(32), "qa"),
    ],
    { protocol: "otlp-http/json", projectId: PROJECT_ID },
  );
  expect(result.status).toBe(200);
  const scorecard = await withWorkspace(
    workspace.owner,
    workspace.id,
    (context) =>
      getScorecard(context, "development", { by: "key.issue", days: 7 }),
  );
  // Three executions in three runs, by two agents: the reviewer once.
  expect(scorecard.rows).toMatchObject([{ runs: 3, executions: 3, agents: 2 }]);
});
