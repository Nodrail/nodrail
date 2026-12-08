// The step query in Cloud (GET /runs/steps, MCP query_steps with a token,
// the console's Insights): the SDK's query, aggregated in SQL over what the
// control plane keeps, with each step counted once whether it came through
// connected mode, a local hook's report, or both.
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  queryRuns,
  stepQuery,
  type RunEvent,
  type StepQueryInput,
} from "@nodrail/sdk";
import * as projections from "@/app/api/v1/contracts/projections/route";
import { randomUUID } from "node:crypto";
import { compilePolicies } from "@nodrail/sdk/yaml";
import { readWorkspace, withRuntime, withWorkspace } from "@/server/db/context";
import { admissionId } from "@/server/modules/runtime/admission";
import { runtimeCaller } from "@/server/modules/runtime/caller";
import { pauseAgent, resumeAgent } from "@/server/modules/agents";
import { listRuns } from "@/server/modules/runs";
import { stopRun } from "@/server/modules/stops";
import { recordHostDecisions } from "@/server/modules/runtime/host-decisions";
import { outcomeRunKey } from "@/server/modules/outcomes/ingest";
import { storedRunPolicy } from "@/server/modules/runs/policy";
import { findEnvironment } from "@/server/modules/workspaces";
import {
  CALL_BUDGET,
  GATE_CALLS_CUT,
  querySteps,
} from "@/server/modules/steps";
import { runRefOf } from "@/server/modules/usage/sessions";
import {
  projectionInput,
  receiptAttributes,
  reviewer,
  without,
} from "../support/contract-fixtures";
import { ORIGIN, REPOSITORY, useIssuer } from "./oidc-issuer";
import { DAY, ago, pr, submitter, trusted } from "./outcomes-world";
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
  RULES,
  seedFixture,
  step,
  work,
} from "./runs-world";
import {
  admin,
  createAgent,
  issueToken,
  useDatabase,
  workspaceWithToken,
  type TestWorkspace,
} from "./world";

useDatabase();
const submit = submitter(useIssuer());
beforeEach(() => vi.stubEnv("APP_ORIGIN", ORIGIN));

const query = (w: TestWorkspace, input: StepQueryInput) =>
  readWorkspace(w.owner, w.id, (context) =>
    querySteps(context, ENV, stepQuery.parse(input)),
  );

const rowsOf = async (w: TestWorkspace, input: StepQueryInput) =>
  (await query(w, input)).rows;

/** Agent starts a connected hook decided, admitted, in one run. */
const hostDecisions = (token: string, items: Record<string, unknown>[]) =>
  withRuntime(token, "decisions:write", async (context) => {
    const caller = await runtimeCaller(context);
    const decisions = items.map((item) => {
      const key = `claude-code:${randomUUID()}`;
      const digest = "a".repeat(64);
      return {
        idempotency_key: key,
        tool: "claude-code",
        operation: "agent",
        decided_at: new Date().toISOString(),
        policy_digest: digest,
        run: { key: "feat/hooked" },
        admission_id: admissionId(caller, key, digest),
        ...item,
      };
    });
    const { results } = await recordHostDecisions(context, { decisions });
    for (const result of results) expect(result).toHaveProperty("action_id");
  });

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

  test("a call a hook denied by a gate, sent without its arguments, counts as held", async () => {
    const { w, token } = await rig();
    const compiled = compilePolicies([{ name: "rules.yaml", text: RULES }]);
    if (!compiled.ok || compiled.document.version === 1)
      throw new Error("RULES");
    const gate = compiled.document.gates.find(
      ({ name }) => name === "QA before a deploy",
    )!;
    // As a connected hook reports them by default: the gate by the id the
    // file gives it, the call with no resource value and no parameters.
    const hidden = { resource: { kind: "agent", id: "redacted" }, params: {} };
    await hostDecisions(token, [
      {
        ...hidden,
        verdict: "deny",
        rule: { id: gate.id },
        denial: { kind: "gate", id: gate.id },
      },
      { ...hidden, verdict: "allow", rule: { id: "start-subagents" } },
    ]);
    // Neither carries a resource the gate's could match: the denied one is
    // the gate's by its id, the allowed one by its tool and operation, as a
    // local read counts it. A call with its arguments is still matched as
    // the gate matches it: a start of helper isn't the gate's.
    const rate = async () =>
      (await rowsOf(w, { measures: ["gate_fail_rate"] }))[0]?.values;
    expect(await rate()).toEqual({ gate_fail_rate: { held: 1, of: 2 } });
    const shown = { kind: "agent", id: "helper" };
    await hostDecisions(token, [
      {
        resource: shown,
        params: { subagent_type: "helper" },
        verdict: "allow",
      },
    ]);
    expect(await rate()).toEqual({ gate_fail_rate: { held: 1, of: 2 } });
  });

  describe("a call refused before it was recorded is counted nowhere", () => {
    const hidden = { resource: { kind: "agent", id: "redacted" }, params: {} };
    const gateRate = async (w: TestWorkspace) =>
      (await rowsOf(w, { measures: ["gate_fail_rate"] }))[0]?.values;
    /** The QA gate, as the hook names it. */
    function qaGate() {
      const compiled = compilePolicies([{ name: "rules.yaml", text: RULES }]);
      if (!compiled.ok || compiled.document.version === 1)
        throw new Error("RULES");
      return compiled.document.gates.find(
        ({ name }) => name === "QA before a deploy",
      )!;
    }
    const heldByGate = () => {
      const gate = qaGate();
      return {
        ...hidden,
        verdict: "deny",
        rule: { id: gate.id },
        denial: { kind: "gate", id: gate.id },
      };
    };

    test("as the hook marks it, or as an older hook's denial kind says", async () => {
      const { w, token } = await rig();
      await hostDecisions(token, [
        heldByGate(),
        // A refusal with no kind (an unreachable control plane, say),
        // marked by the hook.
        { ...hidden, verdict: "deny", recorded: false },
        // From hooks that don't mark it: their kinds say so.
        {
          ...hidden,
          verdict: "deny",
          rule: { id: "solo" },
          denial: { kind: "run_limit", id: "solo", active: 1, max: 1 },
        },
        {
          ...hidden,
          verdict: "deny",
          rule: { id: "migrations" },
          denial: { kind: "path_lock", id: "migrations" },
        },
        {
          ...hidden,
          verdict: "deny",
          rule: { id: "monthly" },
          denial: { kind: "telemetry_budget", id: "monthly" },
        },
        { ...hidden, verdict: "deny", paused_agents: ["bot"] },
        // A rule's budget decided it: recorded, and covered.
        {
          ...hidden,
          verdict: "deny",
          rule: { id: "builder-step" },
          denial: { kind: "budget", id: "builder-step" },
        },
      ]);
      // As the local read counts the same calls (sdk coordination-hook.test.ts).
      expect(await gateRate(w)).toEqual({
        gate_fail_rate: { held: 1, of: 2 },
      });
    });

    test("Cloud's own pause and stop denials are left out too", async () => {
      const { w, token } = await rig();
      const run = { key: "feat/refused" };
      await expectCode(dispatch(token, "deploy", run), "DENIED");
      await withWorkspace(w.owner, w.id, (context) =>
        pauseAgent(context, "bot"),
      );
      await expect(dispatch(token, "deploy", run)).rejects.toThrow();
      await withWorkspace(w.owner, w.id, (context) =>
        resumeAgent(context, "bot"),
      );
      const { runs } = await readWorkspace(w.owner, w.id, (context) =>
        listRuns(context, ENV),
      );
      const id = runs.find(({ key }) => key === run.key)!.id;
      await withWorkspace(w.owner, w.id, (context) =>
        stopRun(context, ENV, id, { reason: "wrong branch" }),
      );
      await dispatch(token, "deploy", run).catch(() => null);
      const codes = (
        (await admin.query(
          `SELECT decision_code, payload_safe->'recorded' AS recorded
           FROM nodrail.audit_events WHERE workspace_id = $1
             AND action_request_id IS NOT NULL ORDER BY occurred_at`,
          [w.id],
        )) as { decision_code: string; recorded: boolean | null }[]
      ).map((row) => [row.decision_code, row.recorded]);
      expect(codes).toEqual(
        expect.arrayContaining([
          ["denied_agent_paused", false],
          ["denied_run_stopped", false],
        ]),
      );
      expect(await gateRate(w)).toEqual({
        gate_fail_rate: { held: 1, of: 1 },
      });
      // Rows written before the mark are left out by their code.
      await admin.query(
        `UPDATE nodrail.audit_events SET payload_safe = payload_safe - 'recorded'
         WHERE workspace_id = $1`,
        [w.id],
      );
      expect(await gateRate(w)).toEqual({
        gate_fail_rate: { held: 1, of: 1 },
      });
    });

    test("a late report keeps the mark", async () => {
      const { w, token } = await rig();
      // Without the control plane's admission, a report is late.
      await hostDecisions(token, [
        {
          ...hidden,
          verdict: "deny",
          recorded: false,
          admission_id: undefined,
        },
        {
          ...hidden,
          verdict: "deny",
          rule: { id: "solo" },
          denial: { kind: "run_limit", id: "solo", active: 1, max: 1 },
          admission_id: undefined,
        },
        { ...hidden, verdict: "deny", admission_id: undefined },
      ]);
      const rows = (await admin.query(
        `SELECT decision_code, payload_safe->'recorded' AS recorded
         FROM nodrail.audit_events WHERE workspace_id = $1
           AND decision_code = 'host_reported_late'`,
        [w.id],
      )) as { decision_code: string; recorded: boolean | null }[];
      // The two refusals keep the mark; the plain late deny has none.
      expect(rows.map(({ recorded }) => recorded).sort()).toEqual([
        false,
        false,
        null,
      ]);
    });

    test("pages skip them: a small batch reads only the gate's calls", async () => {
      const { w, token } = await rig();
      await hostDecisions(token, [
        ...Array.from({ length: 4 }, () => ({
          ...hidden,
          verdict: "deny",
          recorded: false,
        })),
        heldByGate(),
        ...Array.from({ length: 4 }, () => ({
          ...hidden,
          verdict: "deny",
          recorded: false,
        })),
        heldByGate(),
      ]);
      const saved = { ...CALL_BUDGET };
      try {
        // Two pages of one: both gate calls, and nothing is cut.
        Object.assign(CALL_BUDGET, { batch: 1, batches: 3 });
        expect(await query(w, { measures: ["gate_fail_rate"] })).toMatchObject({
          rows: [{ values: { gate_fail_rate: { held: 2, of: 2 } } }],
          truncated: false,
        });
      } finally {
        Object.assign(CALL_BUDGET, saved);
      }
    });
  });

  test("a deny rule on a gated call isn't the gate's hold, and other denials aren't read", async () => {
    const { w, token } = await rig();
    const hidden = { resource: { kind: "agent", id: "redacted" }, params: {} };
    await hostDecisions(token, [
      // A host's denial on a tool no gate names: never read.
      {
        tool: "files",
        operation: "file.write",
        resource: { kind: "file", id: "redacted" },
        params: {},
        verdict: "deny",
        rule: { id: "never-write" },
      },
      // A deny rule, not a gate, on a call the gate covers: covered, not held.
      { ...hidden, verdict: "deny", rule: { id: "no-agents-today" } },
    ]);
    const saved = { ...CALL_BUDGET };
    try {
      // One batch of two: only the gate's call is read, so nothing is cut.
      Object.assign(CALL_BUDGET, { batch: 2, batches: 1 });
      expect(await query(w, { measures: ["gate_fail_rate"] })).toMatchObject({
        rows: [{ values: { gate_fail_rate: { held: 0, of: 1 } } }],
        truncated: false,
      });
    } finally {
      Object.assign(CALL_BUDGET, saved);
    }
  });

  test("a resource that is literally redacted, sent with its arguments, is matched as it is", async () => {
    const { w, token } = await rig();
    // An agent named "redacted": its call carries arguments, so the gate
    // matches its resource as written, and a start of it isn't the gate's.
    await hostDecisions(token, [
      {
        resource: { kind: "agent", id: "redacted" },
        params: { subagent_type: "redacted" },
        verdict: "allow",
        rule: { id: "start-subagents" },
      },
    ]);
    // No call the gate covers: no group at all.
    expect(await rowsOf(w, { measures: ["gate_fail_rate"] })).toEqual([]);
  });

  test("gate calls are read in pages, and a query past its budget says it stopped early", async () => {
    const { w, token } = await rig();
    for (const key of ["feat/1", "feat/2", "feat/3"])
      await expectCode(dispatch(token, "deploy", { key }), "DENIED");
    await expectCode(dispatch(token, "helper", { key: "feat/1" }), "READY");
    const measures = ["gate_fail_rate"];
    const whole = {
      group: null,
      values: { gate_fail_rate: { held: 3, of: 3 } },
    };
    expect(await query(w, { measures })).toMatchObject({
      rows: [whole],
      truncated: false,
    });
    const saved = { ...CALL_BUDGET };
    try {
      // One call a page: every call once, none twice.
      Object.assign(CALL_BUDGET, { batch: 1, batches: 100 });
      expect((await query(w, { measures })).rows).toEqual([whole]);
      // Two pages at most: the oldest two, and the answer says so.
      Object.assign(CALL_BUDGET, { batch: 1, batches: 2 });
      expect(await query(w, { measures })).toMatchObject({
        rows: [{ group: null, values: { gate_fail_rate: { held: 2, of: 2 } } }],
        truncated: true,
        notes: [GATE_CALLS_CUT],
      });
      // Out of time after the first page.
      Object.assign(CALL_BUDGET, { batch: 1, batches: 100, ms: 0 });
      expect(await query(w, { measures })).toMatchObject({
        truncated: true,
        notes: [GATE_CALLS_CUT],
      });
    } finally {
      Object.assign(CALL_BUDGET, saved);
    }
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

  test("groups by the agent's revision, connected and reported alike", async () => {
    const before = `sha256:${"1".repeat(64)}`;
    const after = `sha256:${"2".repeat(64)}`;
    const { w, token } = await rig();
    // Connected: the hook sends the revision with the finish.
    const finish = async (id: string, verdict: string, revision?: string) => {
      await step(token, {
        run: { key: "feat/skill" },
        step: { id, agent: "qa" },
        event: "started",
      });
      await step(token, {
        run: { key: "feat/skill" },
        step: { id, agent: "qa" },
        event: "finished",
        receipt: { text: `\`\`\`nodrail-receipt\nverdict: ${verdict}\n\`\`\`` },
        ...(revision ? { revision } : {}),
      });
    };
    await finish("qa-1", "fail", before);
    await finish("qa-2", "pass", after);
    await finish("qa-3", "pass");
    // A revision goes with a finish only.
    await expect(
      step(token, {
        run: { key: "feat/skill" },
        step: { id: "qa-4", agent: "qa" },
        event: "started",
        revision: after,
      }),
    ).rejects.toThrow("INVALID_INPUT");
    // Reported: a local hook's span carries it as an attribute.
    const attrs = receiptAttributes();
    const sent = await send(
      await reportingToken(w, w.owner),
      [
        span("nodrail.run.event", {
          "nodrail.machine": attrs["nodrail.machine"],
          "nodrail.host": attrs["nodrail.host"],
          "nodrail.agent": "qa",
          "nodrail.run": "f".repeat(32),
          "nodrail.step": "qa-local",
          "nodrail.run.event": "step.finished",
          "nodrail.verdict": "pass",
          "nodrail.agent.revision": after,
        }),
      ],
      { protocol: "otlp-http/json", projectId: PROJECT_ID },
    );
    expect(sent.status).toBe(200);
    expect(
      await rowsOf(w, { agent: "qa", group_by: "revision", since: "7d" }),
    ).toEqual([
      { group: before, values: { count: 1 } },
      { group: after, values: { count: 2 } },
      { group: null, values: { count: 1 } },
    ]);
    // Filtered to one revision, and listed with it.
    const answer = await query(w, {
      where: { revision: after },
      group_by: "verdict",
      list: 5,
      since: "7d",
    });
    expect(answer.rows).toEqual([{ group: "pass", values: { count: 2 } }]);
    expect(answer.steps?.map((each) => each.record.revision)).toEqual([
      after,
      after,
    ]);
  });

  /** A connected step, and the same step as a local hook reports it. */
  async function twin(options: {
    enrolled: string | null;
    machine: string;
    at?: number;
    projectId?: string;
  }) {
    const { w, token } = await rig();
    await work(token, "feat/twice", "qa", "pass");
    if (options.enrolled)
      await admin.query(
        `UPDATE nodrail.installations
         SET enrollment_project_id = $2, enrollment_owner_id = $3,
             enrollment_machine_id = $4::uuid
         WHERE workspace_id = $1`,
        [
          w.id,
          PROJECT_ID,
          w.owner.userId,
          options.enrolled.replace(
            /^(.{8})(.{4})(.{4})(.{4})(.{12})$/,
            "$1-$2-$3-$4-$5",
          ),
        ],
      );
    const [connected]: { step_key: string }[] = await admin.query(
      `SELECT step_key FROM nodrail.run_steps WHERE workspace_id = $1`,
      [w.id],
    );
    const sent = await send(
      await reportingToken(w, w.owner),
      [
        span(
          "nodrail.run.event",
          {
            "nodrail.machine": options.machine,
            "nodrail.host": "claude-code",
            "nodrail.agent": "qa",
            "nodrail.run": runRefOf("feat/twice"),
            "nodrail.step": connected!.step_key,
            "nodrail.run.event": "step.finished",
            "nodrail.verdict": "pass",
          },
          options.at,
        ),
      ],
      {
        protocol: "otlp-http/json",
        ...(options.projectId === undefined
          ? { projectId: PROJECT_ID }
          : options.projectId
            ? { projectId: options.projectId }
            : {}),
      },
    );
    expect(sent.status).toBe(200);
    const [reported]: { n: number }[] = await admin.query(
      `SELECT count(*)::int AS n FROM nodrail.reported_events
       WHERE workspace_id = $1 AND run_event = 'step.finished'`,
      [w.id],
    );
    expect(reported?.n).toBe(1);
    return (await rowsOf(w, { group_by: "agent" }))[0]?.values.count;
  }

  test("a step reported locally and sent through connected mode counts once", async () => {
    const machine = "d".repeat(32);
    // From the project's enrolled installation: one step.
    expect(await twin({ enrolled: machine, machine })).toBe(1);
    // An enrolled installation on another machine did other work: two.
    expect(await twin({ enrolled: "e".repeat(32), machine })).toBe(2);
  });

  test("without an enrollment to compare, the same step finished within minutes counts once", async () => {
    const machine = "d".repeat(32);
    expect(await twin({ enrolled: null, machine })).toBe(1);
    expect(
      await twin({ enrolled: null, machine, at: Date.now() - 3_600_000 }),
    ).toBe(2);
  });

  test("a report bound to no project counts for nothing", async () => {
    // Schema 1 or unbound: it can't be told apart from the step it repeats.
    expect(
      await twin({ enrolled: null, machine: "d".repeat(32), projectId: "" }),
    ).toBe(1);
    const { w } = await workspaceWithToken();
    const sent = await send(
      await reportingToken(w, w.owner),
      [
        span("nodrail.run.event", {
          "nodrail.machine": "d".repeat(32),
          "nodrail.host": "claude-code",
          "nodrail.agent": "qa",
          "nodrail.run": "a".repeat(32),
          "nodrail.step": "step-1",
          "nodrail.run.event": "step.finished",
        }),
      ],
      { protocol: "otlp-http/json" },
    );
    expect(sent.status).toBe(200);
    expect(await rowsOf(w, {})).toEqual([]);
  });
});

/** Moves a step's finish back in time, as if it had finished then. */
const finishedAgo = (w: TestWorkspace, step: string, ms: number) =>
  admin.query(
    `UPDATE nodrail.run_steps SET finished_at = $3
     WHERE workspace_id = $1 AND step_key = $2`,
    [w.id, step, new Date(Date.now() - ms)],
  );

describe("per_merged", () => {
  test("adds up the steps before each merge, per pull request; a base branch merges none", async () => {
    const { w } = await trusted();
    await publish(w);
    const token = await issueToken(w, await createAgent(w, "bot"));
    const feature = outcomeRunKey(REPOSITORY, "feat-1");
    const base = outcomeRunKey(REPOSITORY, "main");
    const spend = { usd: 2, tokens: 10 };
    for (const [key, at] of [
      [feature, 6 * DAY],
      [feature, 6 * DAY],
      [feature, 3 * DAY],
      // After the last merge: no pull request has it yet.
      [feature, 1 * DAY],
      [base, 3 * DAY],
    ] as const)
      await finishedAgo(w, await work(token, key, "dev", "done", spend), at);
    await submit(w, [
      pr(1, { head_branch: "feat-1", merged_at: ago(5 * DAY) }),
      pr(2, { head_branch: "feat-1", merged_at: ago(2 * DAY) }),
      // From main into a release branch: main's own runs still merge none.
      pr(3, {
        head_branch: "main",
        base_branch: "release",
        merged_at: ago(1 * DAY),
      }),
    ]);
    // main is pr 3's head, and pr 1 and 2's base.
    expect(
      await rowsOf(w, { measures: ["count", "per_merged(usage.usd)"] }),
    ).toEqual([
      {
        group: null,
        values: {
          count: 5,
          "per_merged(usage.usd)": { sum: 6, merged: 2 },
        },
      },
    ]);
  });
});

const PARITY = `- required_engine_version: 4
- contracts:
    shapes:
      qa-result:
        properties:
          verdict: { values: [pass, fail], role: verdict }
          ticket: { type: integer, min: 0, report: true }
    receipts:
      qa: { shape: qa-result }
- rule: Start subagents
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow
- gate: QA before a deploy
  id: qa-before-deploy
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: exact, value: deploy }
  requires:
    - { agent: qa, verdict: pass }
  otherwise: deny
`;

describe("the same query, locally and in Cloud", () => {
  test("gives the same answer for count, first_pass and gate_fail_rate by a receipt field", async () => {
    const { w, token } = await workspaceWithToken();
    await publish(w, PARITY);
    const qa = async (
      key: string,
      id: string,
      text: string,
      deploy = false,
    ) => {
      const run = { key, step: { id, agent: "qa" } };
      await step(token, { run: { key }, step: run.step, event: "started" });
      if (deploy) await expectCode(dispatch(token, "deploy", run), "DENIED");
      await step(token, {
        run: { key },
        step: run.step,
        event: "finished",
        receipt: { text: `\`\`\`nodrail-receipt\n${text}\n\`\`\`` },
      });
    };
    await qa("feat/p1", "qa-1", "verdict: fail\nticket: 1", true);
    await qa("feat/p1", "qa-2", "verdict: pass\nticket: 1");
    await expectCode(dispatch(token, "deploy", { key: "feat/p1" }), "READY");
    await qa("feat/p2", "qa-3", "verdict: pass\nticket: 2");
    await expectCode(dispatch(token, "deploy", { key: "feat/p2" }), "READY");

    const gates = await withWorkspace(w.owner, w.id, async (context) =>
      storedRunPolicy(context, (await findEnvironment(context, ENV)).id),
    ).then((policy) => policy.gates);
    const requirement = gates[0]?.requires[0];
    const contract =
      requirement && "contract" in requirement ? requirement.contract : null;
    // The gate pins qa's receipt contract: a local receipt read with it.
    expect(contract).toEqual(expect.any(String));
    const at = new Date().toISOString();
    const finished = (
      id: string,
      verdict: string,
      ticket: number,
    ): RunEvent => ({
      type: "step.finished",
      step: id,
      agent: "qa",
      at,
      verdict,
      findings: [],
      usage: {},
      receipt: {
        name: "qa-result",
        contract: contract ?? `sha256:${"0".repeat(64)}`,
        state: "valid",
        via: "stop",
        value: { verdict, ticket },
        findings: null,
        issues: [],
        reason: null,
      },
    });
    const deploy = (
      agent: string,
      step: string | null,
      outcome: "allow" | "deny",
    ): RunEvent => ({
      type: "action",
      step,
      agent,
      at,
      tool: "claude-code",
      operation: "agent",
      outcome,
      ...(outcome === "deny" ? { gate: "qa-before-deploy" } : {}),
    });
    const local = queryRuns(
      [
        {
          run: "feat/p1",
          events: [
            deploy("qa", "qa-1", "deny"),
            finished("qa-1", "fail", 1),
            finished("qa-2", "pass", 1),
            deploy("main", null, "allow"),
          ],
        },
        {
          run: "feat/p2",
          events: [finished("qa-3", "pass", 2), deploy("main", null, "allow")],
        },
      ],
      stepQuery.parse({
        group_by: "value.ticket",
        measures: ["count", "first_pass", "gate_fail_rate"],
      }),
      { gates },
    );
    const cloud = await query(w, {
      group_by: "value.ticket",
      measures: ["count", "first_pass", "gate_fail_rate"],
    });
    expect(cloud.rows).toEqual([
      {
        group: 1,
        values: {
          count: 2,
          first_pass: { count: 0, of: 1 },
          gate_fail_rate: { held: 1, of: 1 },
        },
      },
      {
        group: 2,
        values: {
          count: 1,
          first_pass: { count: 1, of: 1 },
          gate_fail_rate: { held: 0, of: 0 },
        },
      },
      {
        group: null,
        values: {
          count: 0,
          first_pass: { count: 0, of: 0 },
          gate_fail_rate: { held: 0, of: 2 },
        },
      },
    ]);
    expect(local.rows).toEqual(cloud.rows);
  });
});
