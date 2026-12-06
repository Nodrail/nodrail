// The step query in Cloud (GET /runs/steps, MCP query_steps with a token,
// the console's Insights): the SDK's query, aggregated in SQL over what the
// control plane keeps, with each step counted once whether it came through
// connected mode, a local hook's report, or both.
import { describe, expect, test } from "vitest";
import { stepQuery, type StepQueryInput } from "@nodrail/sdk";
import * as projections from "@/app/api/v1/contracts/projections/route";
import { readWorkspace } from "@/server/db/context";
import { querySteps } from "@/server/modules/steps";
import { runRefOf } from "@/server/modules/usage/sessions";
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
import {
  dispatch,
  ENV,
  expectCode,
  publish,
  rig,
  seedFixture,
  step,
  work,
} from "./runs-world";
import {
  admin,
  useDatabase,
  workspaceWithToken,
  type TestWorkspace,
} from "./world";

useDatabase();

const query = (w: TestWorkspace, input: StepQueryInput) =>
  readWorkspace(w.owner, w.id, (context) =>
    querySteps(context, ENV, stepQuery.parse(input)),
  );

const rowsOf = async (w: TestWorkspace, input: StepQueryInput) =>
  (await query(w, input)).rows;

const CUSTOM_RECEIPTS = `- required_engine_version: 4
- contracts:
    shapes:
      qa-result:
        properties:
          verdict: { values: [pass, fail], role: verdict }
          ticket: { type: integer, min: 0, report: true }
          private_note: { type: string, max: 100, optional: true, classification: secret }
    receipts:
      qa: { shape: qa-result }
`;

async function reportedReceipt(token: string, id: string, text: string) {
  await step(token, {
    run: { key: "custom-field" },
    step: { id, agent: "qa" },
    event: "started",
  });
  await step(token, {
    run: { key: "custom-field" },
    step: { id, agent: "qa" },
    event: "finished",
    receipt: { text: `Done.\n\n\`\`\`nodrail-receipt\n${text}\n\`\`\`` },
  });
}

describe("the step query in Cloud", () => {
  test("counts steps, first passes and every call a gate is about", async () => {
    const { w, token } = await rig();
    await seedFixture(w, token);
    const measures = ["count", "first_pass", "gate_fail_rate"];
    const rows = await rowsOf(w, { group_by: "agent", measures });
    const by = Object.fromEntries(rows.map((row) => [row.group, row.values]));
    expect(by.qa).toMatchObject({
      count: 8,
      first_pass: { count: 1, of: 3 },
    });
    expect(by.main).toMatchObject({ count: 0, gate_fail_rate: { held: 3 } });
    expect(await rowsOf(w, { agent: "QA", group_by: "verdict" })).toEqual([
      { group: "fail", values: { count: 4 } },
      { group: "pass", values: { count: 4 } },
    ]);
    expect(await rowsOf(w, { agent: "qa", group_by: "key.issue" })).toEqual([
      { group: null, values: { count: 8 } },
    ]);
  });

  test("a call a host decided counts in the gate's denominator", async () => {
    const { w, token } = await rig();
    await expectCode(dispatch(token, "deploy", { key: "feat/h" }), "DENIED");
    await expectCode(dispatch(token, "helper", { key: "feat/h" }), "READY");
    const measures = ["gate_fail_rate"];
    // The helper isn't a gated target: one call is the gate's, and held.
    expect(await rowsOf(w, { measures })).toEqual([
      { group: null, values: { gate_fail_rate: { held: 1, of: 1 } } },
    ]);
    // The same calls as a host that decided them reports them: the gate
    // that denied names itself, and nothing else changes.
    await admin.query(
      `UPDATE nodrail.action_requests SET decided_by = 'host',
         host_rule_id = run_hold->>'id', run_hold = NULL,
         policy_digest = repeat('a', 64), host_decided_at = clock_timestamp(),
         body_digest = 'sha256:' || repeat('b', 64)
       WHERE workspace_id = $1`,
      [w.id],
    );
    expect(await rowsOf(w, { measures })).toEqual([
      { group: null, values: { gate_fail_rate: { held: 1, of: 1 } } },
    ]);
  });

  test("groups by a declared receipt's projected fields, never what isn't kept", async () => {
    const { w, token } = await workspaceWithToken();
    await publish(w, CUSTOM_RECEIPTS);
    await reportedReceipt(
      token,
      "qa-b",
      "verdict: pass\nticket: 1234\nprivate_note: private",
    );
    await reportedReceipt(token, "qa-retry", "verdict: pass\nticket: 1234");
    expect(await rowsOf(w, { group_by: "value.ticket" })).toEqual([
      { group: 1234, values: { count: 2 } },
    ]);
    expect(
      await rowsOf(w, { group_by: "value.private_note", list: 5 }),
    ).toEqual([{ group: null, values: { count: 2 } }]);
    const listed = await query(w, { list: 5 });
    expect(JSON.stringify(listed)).not.toContain("private");
  });
});

describe("reported steps", () => {
  test("read the projected receipt of the latest finish in its exact source", async () => {
    const workspace = await workspaceWithToken();
    const w = workspace.w;
    const token = await reportingToken(w, w.owner);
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
    const report = async (
      spans: Parameters<typeof send>[1],
      projectId = PROJECT_ID,
    ) => {
      const result = await send(token, spans, {
        protocol: "otlp-http/json",
        schema: "3",
        projectId,
      });
      expect(result.status).toBe(200);
      expect(
        Number(json(result.bytes).partialSuccess?.rejectedSpans ?? 0),
      ).toBe(0);
    };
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
    const byMajor = { group_by: "value.findings.major", since: "7d" };
    expect(await rowsOf(w, byMajor)).toEqual([
      { group: 1, values: { count: 1 } },
    ]);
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
    expect(await rowsOf(w, byMajor)).toEqual([
      { group: null, values: { count: 1 } },
    ]);
    expect(await rowsOf(w, { group_by: "state", since: "7d" })).toEqual([
      { group: "invalid", values: { count: 1 } },
    ]);
  });

  test("an agent's name counts as one, however it was spelled", async () => {
    const { w } = await workspaceWithToken();
    const token = await reportingToken(w, w.owner);
    const attrs = receiptAttributes();
    const finish = (run: string, agent: string) =>
      span("nodrail.run.event", {
        "nodrail.machine": attrs["nodrail.machine"],
        "nodrail.host": attrs["nodrail.host"],
        "nodrail.agent": agent,
        "nodrail.run": run,
        "nodrail.step": "step-1",
        "nodrail.run.event": "step.finished",
      });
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
    expect(await rowsOf(w, { group_by: "agent", since: "7d" })).toEqual([
      { group: "qa", values: { count: 1 } },
      { group: "reviewer", values: { count: 2 } },
    ]);
  });

  test("a step reported locally and sent through connected mode counts once", async () => {
    const { w, token } = await rig();
    await work(token, "feat/twice", "qa", "pass");
    const machine = "d".repeat(32);
    await admin.query(
      `UPDATE nodrail.installations
       SET enrollment_project_id = $2, enrollment_owner_id = $3,
           enrollment_machine_id = $4::uuid
       WHERE workspace_id = $1`,
      [
        w.id,
        PROJECT_ID,
        w.owner.userId,
        machine.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5"),
      ],
    );
    const [connected]: { step_key: string }[] = await admin.query(
      `SELECT step_key FROM nodrail.run_steps WHERE workspace_id = $1`,
      [w.id],
    );
    const reporter = await reportingToken(w, w.owner);
    const sent = await send(
      reporter,
      [
        span("nodrail.run.event", {
          "nodrail.machine": machine,
          "nodrail.host": "claude-code",
          "nodrail.agent": "qa",
          "nodrail.run": runRefOf("feat/twice"),
          "nodrail.step": connected!.step_key,
          "nodrail.run.event": "step.finished",
          "nodrail.verdict": "pass",
        }),
      ],
      { protocol: "otlp-http/json", projectId: PROJECT_ID },
    );
    expect(sent.status).toBe(200);
    const [reported]: { n: number }[] = await admin.query(
      `SELECT count(*)::int AS n FROM nodrail.reported_events
       WHERE workspace_id = $1 AND run_event = 'step.finished'`,
      [w.id],
    );
    expect(reported?.n).toBe(1);
    expect(await rowsOf(w, { group_by: "agent" })).toEqual([
      { group: "qa", values: { count: 1 } },
    ]);
  });
});
