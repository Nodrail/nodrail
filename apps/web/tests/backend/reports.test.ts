import { describe, expect, test } from "vitest";
import type { ReportWindow } from "@/contracts/v1/reports";
import { readWorkspace } from "@/server/db/context";
import { getReport } from "@/server/modules/reports";
import { expectedReport, withoutIds } from "../support/report-fixture";
import {
  dispatch,
  ENV,
  expectCode,
  publish,
  rig,
  seedFixture,
} from "./runs-world";
import {
  admin,
  createPerson,
  useDatabase,
  workspaceWithToken,
  type TestWorkspace,
} from "./world";

useDatabase();

const report = (w: TestWorkspace, days: ReportWindow = 30) =>
  readWorkspace(w.owner, w.id, (context) => getReport(context, ENV, days));

const ageRun = (w: TestWorkspace, key: string, days: number) =>
  admin.query(
    `UPDATE nodrail.runs
     SET last_activity_at = clock_timestamp() - make_interval(days => $3)
     WHERE workspace_id = $1 AND key = $2`,
    [w.id, key, days],
  );

describe("reports through the database", () => {
  test("match the hand-counted fixture, by window", async () => {
    const { w, token } = await rig();
    await seedFixture(w, token);
    expect(withoutIds(await report(w))).toEqual(withoutIds(expectedReport));

    // A run last active ten days ago is in the 30-day window, not the 7-day one.
    await ageRun(w, "feat/e", 10);
    expect((await report(w, 30)).runs.count).toBe(5);
    expect((await report(w, 7)).runs).toMatchObject({
      count: 4,
      medianSteps: 3.5,
      withoutHold: { count: 1, of: 4 },
    });
    await ageRun(w, "feat/e", 100);
    expect((await report(w, 90)).runs.count).toBe(4);
  });

  test("an environment with no runs or gates reports nothing", async () => {
    const { w } = await workspaceWithToken();
    expect(await report(w)).toEqual({
      gates: [],
      budgets: [],
      agents: [],
      runs: {
        count: 0,
        medianSteps: null,
        withoutHold: { count: 0, of: 0 },
        reworkLoops: 0,
        withRework: 0,
        spend: { usd: 0, tokens: 0 },
      },
      checks: [],
      topRuns: [],
    });
  });

  test("reports read the rules live now", async () => {
    const { w, token } = await rig();
    await expectCode(dispatch(token, "deploy", { key: "feat/x" }), "DENIED");
    await publish(w, RULES_WITHOUT_GATES);
    const now = await report(w);
    expect(now.gates).toEqual([]);
    expect(now.runs).toMatchObject({ count: 1 });
  });

  test("another workspace's runs are not counted", async () => {
    const { w, token } = await rig();
    await expectCode(dispatch(token, "deploy", { key: "feat/x" }), "DENIED");
    const other = await rig();
    expect((await report(other.w)).runs.count).toBe(0);
    expect((await report(w)).runs.count).toBe(1);
  });

  test("a stranger cannot read a workspace's reports", async () => {
    const { w } = await rig();
    const stranger = await createPerson("Stranger");
    await expect(
      readWorkspace(stranger, w.id, (context) => getReport(context, ENV, 30)),
    ).rejects.toBeTruthy();
  });
});

const RULES_WITHOUT_GATES = `- required_engine_version: 3

- rule: Start subagents
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow
`;
