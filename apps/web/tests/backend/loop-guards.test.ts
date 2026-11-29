// Loop guards on calls Cloud decides (M4): a plugin client or an SDK
// `authorize` host submits each call, and Cloud judges a version 5 policy's
// guards with the run's history, as the hook does on its host. Identical
// means the same descriptor (tool, operation, resource and parameters); a
// breaker counts the failures the client reported.
import { randomUUID } from "node:crypto";
import type { ActionStatus } from "@nodrail/sdk/protocol";
import { describe, expect, test } from "vitest";
import { reportOutcome, submitAction } from "@/server/modules/runtime";
import { getRun } from "@/server/modules/runs";
import { withWorkspace } from "@/server/db/context";
import { call, ENV, permit, publish } from "./runs-world";
import {
  admin,
  createAgent,
  createWorkspace,
  issueToken,
  useDatabase,
} from "./world";

useDatabase();

const GUARDED = (guard: string) => `- required_engine_version: 6
- rule: Publish
  tool: outbox
  operation: publish
  resource: { kind: mcp_tool, match: any }
  effect: allow
- guard: Same publication again
${guard}
`;

async function guarded(guard: string) {
  const w = await createWorkspace();
  const bot = await createAgent(w, "bot");
  const token = await issueToken(w, bot);
  await publish(w, GUARDED(guard));
  return { w, token, key: `feat/${randomUUID().slice(0, 8)}` };
}

const submit = (token: string, params: object, key?: string) =>
  call(token, "actions:submit", (context) =>
    submitAction(context, randomUUID(), {
      tool: "outbox",
      operation: "publish",
      resource: { kind: "mcp_tool", id: "outbox" },
      params,
      ...(key ? { run: { key } } : {}),
    }),
  );

const report = (token: string, action: ActionStatus, outcome: string) =>
  call(token, "reports:write-own", (context) =>
    reportOutcome(context, action.action_id, {
      report_key: randomUUID(),
      outcome,
    }),
  );

const denials = (workspaceId: string) =>
  admin.query(
    `SELECT payload_safe FROM nodrail.audit_events
     WHERE workspace_id = $1 AND decision_code = 'denied_by_guard'
     ORDER BY occurred_at`,
    [workspaceId],
  ) as Promise<{ payload_safe: Record<string, unknown> }[]>;

describe("loop guards on calls Cloud decides", () => {
  test("the third identical call is denied, naming the guard by its declared id; another input goes ahead", async () => {
    const { w, token, key } = await guarded(
      "  id: no-repeats\n  repeats: 2\n  tool: outbox",
    );
    expect((await submit(token, { n: 1 }, key)).code).toBe("READY");
    expect((await submit(token, { n: 1 }, key)).code).toBe("READY");
    expect(await submit(token, { n: 1 }, key)).toMatchObject({
      code: "DENIED",
      reason: "guard",
    });
    // Denied attempts count too: repeating the denied call keeps it denied.
    expect((await submit(token, { n: 1 }, key)).code).toBe("DENIED");
    expect(await denials(w.id)).toEqual([
      {
        payload_safe: {
          detail:
            "guard no-repeats: outbox ran with the same input 2 times in a row (limit 2). Change the approach or the input, then retry.",
        },
      },
      {
        payload_safe: {
          detail:
            "guard no-repeats: outbox ran with the same input 3 times in a row (limit 2). Change the approach or the input, then retry.",
        },
      },
    ]);
    expect((await submit(token, { n: 2 }, key)).code).toBe("READY");
    // Outside a run there is no history: a guard never holds the call.
    for (let index = 0; index < 4; index += 1)
      expect((await submit(token, { n: 1 })).code).toBe("READY");
  });

  test("then: stop_run stops the run, by the guard, and its next call is denied as stopped", async () => {
    const { w, token, key } = await guarded(
      "  id: no-repeats\n  repeats: 2\n  then: stop_run",
    );
    await submit(token, { n: 1 }, key);
    await submit(token, { n: 1 }, key);
    expect((await submit(token, { n: 1 }, key)).reason).toBe("guard");
    expect(await submit(token, { n: 2 }, key)).toMatchObject({
      code: "DENIED",
      reason: "run_stopped",
    });
    const [run] = (await admin.query(
      `SELECT id FROM nodrail.runs WHERE workspace_id = $1 AND key = $2`,
      [w.id, key],
    )) as { id: string }[];
    const detail = await withWorkspace(w.owner, w.id, (context) =>
      getRun(context, ENV, run!.id),
    );
    expect(detail.stop).toEqual({
      at: expect.any(String),
      by: { kind: "guard", guard: "no-repeats" },
      reason:
        "guard no-repeats: outbox ran with the same input 2 times in a row (limit 2)",
    });
  });

  test("a breaker opens after the reported failures; a success closes it", async () => {
    const { token, key } = await guarded(
      "  id: breaker\n  failures: 2\n  tool: outbox",
    );
    for (let index = 0; index < 2; index += 1) {
      const action = await submit(token, { n: 1 }, key);
      expect((await permit(token, action)).code).toBe("ALLOW");
      await report(token, action, "failure");
    }
    const held = await submit(token, { n: 1 }, key);
    expect(held).toMatchObject({ code: "DENIED", reason: "guard" });

    // Another call by the agent closes it.
    const other = await submit(token, { n: 2 }, key);
    expect((await permit(token, other)).code).toBe("ALLOW");
    await report(token, other, "success");
    const again = await submit(token, { n: 1 }, key);
    expect(again.code).toBe("READY");
    expect((await permit(token, again)).code).toBe("ALLOW");
  });

  test("a permit rechecks the breaker against failures reported since the submit", async () => {
    const { token, key } = await guarded(
      "  id: breaker\n  failures: 2\n  tool: outbox",
    );
    const first = await submit(token, { n: 1 }, key);
    expect((await permit(token, first)).code).toBe("ALLOW");
    await report(token, first, "failure");
    // One failure so far: both go on to ask for a permit.
    const second = await submit(token, { n: 1 }, key);
    const third = await submit(token, { n: 1 }, key);
    expect([second.code, third.code]).toEqual(["READY", "READY"]);
    expect((await permit(token, second)).code).toBe("ALLOW");
    await report(token, second, "failure");
    expect(await permit(token, third)).toMatchObject({
      code: "DENIED",
      reason: "guard",
    });
  });
});
