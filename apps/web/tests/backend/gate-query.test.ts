// A gate's requirement on a saved query, counted by the control plane for a
// connected project (feature `gate.query`): over the finished steps that
// hosts of that workspace, environment and project sent, whatever the caller
// names. A count past its bounds is never given in part.
import { createHash, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import { GET as capabilities } from "@/app/api/v1/runtime/capabilities/route";
import { GET as statusRoute } from "@/app/api/v1/runtime/queries/status/route";
import type { ProjectApply } from "@/contracts/v1/project-apply";
import { withRuntime, withWorkspace } from "@/server/db/context";
import { applyProject } from "@/server/modules/policies/project-apply";
import { previewPolicyFile } from "@/server/modules/policies/rule-files";
import { submitAction } from "@/server/modules/runtime";
import { recordStep } from "@/server/modules/runs/steps";
import {
  GATE_COUNT_BOUNDS,
  countSteps,
} from "@/server/modules/steps/gate-query";
import { ENV, publish } from "./runs-world";
import {
  admin,
  createWorkspace,
  readerToken,
  useDatabase,
  workspaceWithToken,
  type TestWorkspace,
} from "./world";

useDatabase();

const RULES = `- required_engine_version: 10
- contracts:
    keys:
      issue: { from: [env:NODRAIL_ISSUE], share: cloud }
- queries:
    shipped: { agent: reviewer, where: { verdict: ship }, since: 7d }
    spent: { measures: ["sum(usage.usd)"], since: 7d }
- rule: Push
  agent: support
  command: { prefix: git push }
  effect: allow
- gate: Shipped before a push
  id: shipped-push
  command: { prefix: git push }
  requires:
    - { query: shipped, per: key.issue }
    - { query: spent, where: { "sum(usage.usd)": { min: 1 } } }
`;
const POLICY = createHash("sha256").update(RULES).digest("hex");
const REVISION = "a".repeat(64);

/** A project applied to an environment, with one machine's credential. */
async function enroll(
  w: TestWorkspace,
  projectId: string = randomUUID(),
  environment = ENV,
) {
  const input: ProjectApply = {
    yaml: RULES,
    policy_revision: 1,
    declarations: {
      project_id: projectId,
      agents: [
        { key: "reviewer", description: null },
        { key: "support", description: null },
      ],
    },
    intended: {
      project_id: projectId,
      project: "Support",
      revision: REVISION,
      policy_revision: POLICY,
      files: [],
    },
    machine: {
      id: randomUUID(),
      runtime: "claude-code",
      expected_credential: null,
    },
  };
  return withWorkspace(w.owner, w.id, async (context) => {
    const plan = await previewPolicyFile(context, environment, RULES, input);
    expect(plan.issues).toEqual([]);
    const { enrollment } = await applyProject(context, environment, {
      ...input,
      file_digest: plan.fileDigest,
      policy_revision: plan.policyRevision,
    });
    return {
      projectId,
      token: enrollment!.credential!,
      installationId: enrollment!.installationId,
    };
  });
}

/** The reviewer's finished step, as a hook sends it. */
async function reviewed(
  token: string,
  issue: string | null,
  { verdict = "ship", usd }: { verdict?: string; usd?: number } = {},
) {
  const run = {
    key: `run-${randomUUID()}`,
    ...(issue ? { keys: { issue } } : {}),
  };
  const step = { id: randomUUID(), agent: "reviewer" };
  const send = (body: object) =>
    withRuntime(token, "decisions:write", (context) =>
      recordStep(context, {
        policy_digest: POLICY,
        agent: step.agent,
        run,
        step,
        ...body,
      }),
    );
  await send({ event: "started" });
  await send({
    event: "finished",
    receipt: {
      text: `\`\`\`nodrail-receipt\nverdict: ${verdict}${usd === undefined ? "" : `\nusd: ${usd}\ntokens: 1`}\n\`\`\``,
    },
  });
}

const asked = (overrides: Record<string, string | undefined> = {}) => ({
  policy_digest: POLICY,
  workspace_revision: REVISION,
  gate: "shipped-push",
  requirement: "0",
  value: "ENG-1",
  ...overrides,
});

async function status(
  token: string,
  overrides: Record<string, string | undefined> = {},
) {
  const query = Object.entries(asked(overrides)).filter(
    (pair): pair is [string, string] => pair[1] !== undefined,
  );
  const response = await statusRoute(
    new NextRequest(
      `https://gate.test/api/v1/runtime/queries/status?${new URLSearchParams(query)}`,
      { headers: { authorization: `Bearer ${token}` } },
    ),
    { params: Promise.resolve({}) },
  );
  const body = await response.json();
  return response.ok ? body : `${response.status} ${body.error.code}`;
}

const bounds = { ...GATE_COUNT_BOUNDS };
afterEach(() => {
  Object.assign(GATE_COUNT_BOUNDS, bounds);
  vi.restoreAllMocks();
});

describe("what a project's count holds", () => {
  test("the steps every machine of the project sent, by the run's key", async () => {
    const w = await createWorkspace();
    const a = await enroll(w);
    const b = await enroll(w, a.projectId);
    expect(b.installationId).not.toBe(a.installationId);
    await reviewed(a.token, "ENG-1");
    await reviewed(a.token, "ENG-1", { verdict: "hold" });
    await reviewed(a.token, null);
    expect(await status(b.token)).toEqual({ values: { count: 1 } });
    expect(await status(b.token, { value: "ENG-2" })).toEqual({
      values: { count: 0 },
    });
  });

  test("a sum, and null when no step has a value to add", async () => {
    const w = await createWorkspace();
    const { token } = await enroll(w);
    const spent = () => status(token, { requirement: "1", value: undefined });
    expect(await spent()).toEqual({ values: { "sum(usage.usd)": null } });
    await reviewed(token, "ENG-1", { usd: 1.25 });
    await reviewed(token, "ENG-2", { usd: 0.5 });
    expect(await spent()).toEqual({ values: { "sum(usage.usd)": 1.75 } });
  });

  test("nothing finished before the query's window", async () => {
    const w = await createWorkspace();
    const { token } = await enroll(w);
    await reviewed(token, "ENG-1");
    await admin.query(
      `UPDATE nodrail.run_steps SET started_at = now() - interval '9 days',
              finished_at = now() - interval '8 days' WHERE workspace_id = $1`,
      [w.id],
    );
    expect(await status(token)).toEqual({ values: { count: 0 } });
  });
});

describe("whose steps count", () => {
  test("never another workspace's, with the same project and key", async () => {
    const [one, two] = [await createWorkspace(), await createWorkspace()];
    const a = await enroll(one);
    const b = await enroll(two, a.projectId);
    await reviewed(a.token, "ENG-1");
    expect(await status(a.token)).toEqual({ values: { count: 1 } });
    expect(await status(b.token)).toEqual({ values: { count: 0 } });
  });

  test("never another project's in the same environment", async () => {
    const w = await createWorkspace();
    const a = await enroll(w);
    await reviewed(a.token, "ENG-1");
    const other = randomUUID();
    const count = (projectId: string | null) =>
      withWorkspace(w.owner, w.id, async (context) => {
        const [{ id }] = await context.manager.query(
          `SELECT id FROM nodrail.environments WHERE workspace_id = $1 AND slug = $2`,
          [w.id, ENV],
        );
        return countSteps(
          {
            manager: context.manager,
            workspaceId: w.id,
            environmentId: id,
            projectId,
          },
          {
            agent: "reviewer",
            since: "7d",
            measures: ["count"],
            keys: { issue: "ENG-1" },
          },
        );
      });
    expect(await count(a.projectId)).toEqual({ values: { count: 1 } });
    expect(await count(other)).toEqual({ values: { count: 0 } });
    // A host enrolled in no project reads only such hosts' steps.
    expect(await count(null)).toEqual({ values: { count: 0 } });
  });

  test("never another environment's of the same project", async () => {
    const w = await createWorkspace();
    const a = await enroll(w);
    await reviewed(a.token, "ENG-1");
    const [other] = await admin.query(
      `SELECT slug FROM nodrail.environments WHERE workspace_id = $1 AND slug <> $2 LIMIT 1`,
      [w.id, ENV],
    );
    const b = await enroll(w, a.projectId, other.slug);
    expect(await status(b.token)).toEqual({ values: { count: 0 } });
  });

  test("never a step a person reported with their own token", async () => {
    const w = await createWorkspace();
    const { token, projectId } = await enroll(w);
    await reviewed(token, "ENG-1");
    await admin.query(
      `INSERT INTO nodrail.reported_events
         (workspace_id, environment_id, user_id, project_id, project, host,
          machine, kind, trace_id, span_id, run_event, run, step, agent,
          occurred_at, keys, details)
       SELECT $1, e.id, $2, $3, 'Support', 'claude-code', repeat('a', 32),
              'run.event', repeat('a', 32), repeat('b', 16), 'step.finished',
              'forged', 'forged', 'reviewer', now(), '{"issue":"ENG-1"}',
              '{"verdict":"ship"}'
       FROM nodrail.environments e WHERE e.workspace_id = $1 AND e.slug = $4`,
      [w.id, w.owner.userId, projectId, ENV],
    );
    expect(await status(token)).toEqual({ values: { count: 1 } });
  });

  test("a project whose environment another took over isn't answered", async () => {
    const w = await createWorkspace();
    const a = await enroll(w);
    await admin.query(
      `UPDATE nodrail.policy_versions SET managed_project_id = $2 WHERE workspace_id = $1`,
      [w.id, randomUUID()],
    );
    expect(await status(a.token)).toBe("409 RULE_CHANGED");
  });
});

describe("who may ask, and for what", () => {
  test("a host's credential only: not a person's token, nor a revoked credential", async () => {
    const w = await createWorkspace();
    const { token, installationId } = await enroll(w);
    expect(await status(await readerToken(w))).toBe("401 UNAUTHENTICATED");
    expect(await status(token)).toEqual({ values: { count: 0 } });
    await admin.query(
      `UPDATE nodrail.installation_credentials SET revoked_at = now() WHERE installation_id = $1`,
      [installationId],
    );
    expect(await status(token)).toBe("401 UNAUTHENTICATED");
  });

  test("only a requirement the pinned policy has, with the value it takes", async () => {
    const w = await createWorkspace();
    const { token } = await enroll(w);
    for (const unknown of [
      { gate: "another" },
      { requirement: "2" },
      { policy_digest: "b".repeat(64) },
      { workspace_revision: "b".repeat(64) },
    ])
      expect(await status(token, unknown)).toBe("404 NOT_FOUND");
    for (const unfit of [
      { value: undefined },
      { value: "" },
      { value: "a b" },
      { requirement: "1" },
      { requirement: "-1" },
      // Neither a project, a window nor the command is the caller's to send.
      { project: randomUUID() },
      { since: "90d" },
      { command: "git push" },
    ])
      expect(await status(token, unfit)).toBe("422 INVALID_INPUT");
  });

  test("the server lists gate.query", async () => {
    const w = await createWorkspace();
    const { token } = await enroll(w);
    const response = await capabilities(
      new NextRequest("https://gate.test/api/v1/runtime/capabilities", {
        headers: { authorization: `Bearer ${token}` },
      }),
      { params: Promise.resolve({}) },
    );
    expect((await response.json()).features).toContain("gate.query");
  });
});

describe("a count past its bounds", () => {
  test("says there were too many steps, and gives no part of it", async () => {
    const w = await createWorkspace();
    const { token } = await enroll(w);
    for (let each = 0; each < 3; each += 1) await reviewed(token, "ENG-1");
    GATE_COUNT_BOUNDS.steps = 3;
    expect(await status(token)).toEqual({ values: { count: 3 } });
    GATE_COUNT_BOUNDS.steps = 2;
    expect(await status(token)).toEqual({
      values: null,
      problem: "too_many_steps",
    });
  });

  test("says it ran out of time, and the transaction goes on", async () => {
    const w = await createWorkspace();
    const { token, projectId } = await enroll(w);
    GATE_COUNT_BOUNDS.ms = 0;
    expect(await status(token)).toEqual({ values: null, problem: "timeout" });
    // A statement Postgres itself stops: the count waits on a held lock.
    GATE_COUNT_BOUNDS.ms = 200;
    const holder = admin.createQueryRunner();
    await holder.startTransaction();
    await holder.query(`LOCK TABLE nodrail.run_steps IN ACCESS EXCLUSIVE MODE`);
    try {
      const said = await withRuntime(token, "policy:read", async (context) => {
        const counted = await countSteps(
          { ...context, projectId },
          { since: "7d", measures: ["count"] },
        );
        const [after] = await context.manager.query(
          `SELECT current_setting('statement_timeout') AS at`,
        );
        return { counted, limit: after.at };
      });
      expect(said).toEqual({
        counted: { values: null, problem: "timeout" },
        limit: "5s",
      });
    } finally {
      await holder.rollbackTransaction();
      await holder.release();
    }
  });
});

describe("a call this server decides itself", () => {
  const push = (token: string, issue: string) =>
    withRuntime(token, "actions:submit", (context) =>
      submitAction(context, randomUUID(), {
        tool: "shell",
        operation: "command.run",
        resource: { kind: "command", id: "git push" },
        params: {},
        run: { key: `push-${randomUUID()}`, keys: { issue } },
      }),
    );
  const OWN = RULES.replace("  agent: support\n", "").replace(
    `    - { query: spent, where: { "sum(usage.usd)": { min: 1 } } }\n`,
    "",
  );
  const ship = async (token: string) => {
    const run = { key: "review", keys: { issue: "ENG-1" } };
    const step = { id: "review-1", agent: "reviewer" };
    const send = (body: object) =>
      withRuntime(token, "actions:submit", (context) =>
        recordStep(context, { run, step, ...body }),
      );
    await send({ event: "started" });
    await send({
      event: "finished",
      receipt: { text: "```nodrail-receipt\nverdict: ship\n```" },
    });
  };

  test("reads the same count for its gate", async () => {
    const { w, token } = await workspaceWithToken();
    await publish(w, OWN);
    expect((await push(token, "ENG-1")).code).toBe("DENIED");
    await ship(token);
    expect((await push(token, "ENG-1")).code).toBe("READY");
    expect((await push(token, "ENG-2")).code).toBe("DENIED");
  });

  test("holds it when the count is past its bounds", async () => {
    const { w, token } = await workspaceWithToken();
    await publish(w, OWN);
    await ship(token);
    GATE_COUNT_BOUNDS.ms = 0;
    expect((await push(token, "ENG-1")).code).toBe("DENIED");
  });
});
