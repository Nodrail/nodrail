// The calls a hook let by while this server couldn't answer, told
// afterwards (`run.unanswered`): kept once, as the machine's own claim, for
// the people who see the run; bounded per machine; and read by nothing
// that decides.
import { createHash, randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { POST } from "@/app/api/v1/runtime/runs/unanswered/route";
import { GET as capabilities } from "@/app/api/v1/runtime/capabilities/route";
import { NextRequest } from "next/server";
import {
  UNANSWERED_CALLS_PER_DAY,
  UNANSWERED_CALLS_SHOWN,
} from "@/contracts/v1/unanswered";
import { readWorkspace, withWorkspace } from "@/server/db/context";
import { revokeCredential } from "@/server/modules/agents";
import { getRun, listRuns } from "@/server/modules/runs";
import { postJson } from "./reporting-world";
import { ENV, publish, work } from "./runs-world";
import {
  addMember,
  admin,
  createAgent,
  issueToken,
  useDatabase,
  workspaceWithToken,
  type Person,
  type TestWorkspace,
} from "./world";

useDatabase();

const ref = (run: string) =>
  createHash("sha256").update(run).digest("hex").slice(0, 32);
const digest = () => createHash("sha256").update(randomUUID()).digest("hex");
const call = (more: Record<string, unknown> = {}) => ({
  digest: digest(),
  tool: "outbox",
  operation: "publish",
  entries: ["two-runs", "daily"],
  at: new Date().toISOString(),
  ...more,
});
const tell = (token: string, run: string, calls: unknown[]) =>
  postJson(POST, "runtime/runs/unanswered", token, {
    run_ref: ref(run),
    calls,
  });

/** The run of that key as this person's page reads it. */
async function page(person: Person, w: TestWorkspace, key: string) {
  return readWorkspace(person, w.id, async (context) => {
    const { runs } = await listRuns(context, ENV, {});
    const found = runs.find((run) => run.key === key);
    return found ? getRun(context, ENV, found.id) : null;
  });
}

async function host() {
  const made = await workspaceWithToken();
  await publish(made.w);
  return made;
}

test("the server lists the feature, so a hook tells them", async () => {
  const { token } = await host();
  const answer = await capabilities(
    new NextRequest("http://localhost/api/v1/runtime/capabilities", {
      headers: { authorization: `Bearer ${token}` },
    }),
    { params: Promise.resolve({}) },
  );
  expect((await answer.json()).features).toContain("run.unanswered");
});

test("the run's page shows them; told again, they are kept once", async () => {
  const { w, token } = await host();
  await work(token, "feat/a", "qa", "pass");
  expect((await page(w.owner, w, "feat/a"))?.unanswered).toBeNull();

  const calls = [call(), call(), call({ entries: [] })];
  const first = await tell(token, "feat/a", calls);
  expect(first).toEqual({ status: 200, json: { recorded: 3 } });
  // A retry whose answer was lost, with one more since.
  const again = await tell(token, "feat/a", [...calls, calls[0], call()]);
  expect(again.json).toEqual({ recorded: 4 });

  const shown = (await page(w.owner, w, "feat/a"))!.unanswered!;
  expect(shown.total).toBe(4);
  expect(shown.calls[1]).toEqual({
    tool: "outbox",
    operation: "publish",
    entries: [],
    at: calls[2]!.at,
    receivedAt: expect.any(String),
  });
  await work(token, "feat/b", "qa", "pass");
  expect((await page(w.owner, w, "feat/b"))?.unanswered).toBeNull();
});

test("a machine's wrong clock hides and reorders nothing", async () => {
  const { w, token } = await host();
  await work(token, "feat/a", "qa", "pass");
  const times = [
    "2099-01-01T00:00:00.000Z",
    "1970-01-01T00:00:00.000Z",
    new Date().toISOString(),
  ];
  for (const at of times) await tell(token, "feat/a", [call({ at })]);
  const { calls } = (await page(w.owner, w, "feat/a"))!.unanswered!;
  // The last received first, whatever each said.
  expect(calls.map(({ at }) => at)).toEqual([...times].reverse());
  for (const { receivedAt } of calls)
    expect(Math.abs(Date.parse(receivedAt) - Date.now())).toBeLessThan(60_000);
  // It can't say when it was received either.
  const dated = call({ received_at: times[0] });
  expect((await tell(token, "feat/a", [dated])).status).toBe(422);
});

test("only the credential says whose they are: another workspace, machine or person sees none", async () => {
  const mine = await host();
  const theirs = await host();
  const second = await createAgent(mine.w, "second");
  const secondToken = await issueToken(mine.w, second);
  const viewer = await addMember(mine.w, "viewer");
  for (const token of [mine.token, theirs.token, secondToken])
    await work(token, "feat/same", "qa", "pass");

  // The same run name, and the same call's digest, on three machines.
  const same = call();
  for (const token of [theirs.token, secondToken])
    expect((await tell(token, "feat/same", [same])).json.recorded).toBe(1);
  const runs = await readWorkspace(mine.w.owner, mine.w.id, async (context) => {
    const read = [];
    for (const { id } of (await listRuns(context, ENV, {})).runs)
      read.push(await getRun(context, ENV, id));
    return read;
  });
  expect(
    Object.fromEntries(
      runs.map((run) => [run.agentKey, run.unanswered?.total ?? null]),
    ),
  ).toEqual({ bot: null, second: 1 });
  expect(await page(viewer, mine.w, "feat/same")).toBeNull();
});

test("a revoked credential tells nothing, and one for something else neither", async () => {
  const { w, agent, token } = await host();
  await withWorkspace(w.owner, w.id, (context) =>
    revokeCredential(context, agent.installationId),
  );
  expect((await tell(token, "feat/a", [call()])).status).toBe(401);
  expect((await tell("ndr_000000000000_x", "feat/a", [call()])).status).toBe(
    401,
  );
  expect(
    await admin.query(
      "SELECT 1 FROM nodrail.unanswered_calls WHERE workspace_id = $1",
      [w.id],
    ),
  ).toEqual([]);
});

test.each([
  ["a command for a tool", { tool: "git push origin main" }],
  ["an argument in the operation", { operation: "command.run --token x" }],
  ["a path for an entry", { entries: ["src/secret.ts"] }],
  ["a field it doesn't name", { command: "git push" }],
  ["an agent", { agent: "someone@example.test" }],
  ["a digest that isn't one", { digest: "toolu_01" }],
  ["no time", { at: "yesterday" }],
  ["a time before any clock", { at: "0000-01-01T00:00:00Z" }],
])("refuses %s, and keeps none of the request", async (_label, more) => {
  const { w, token } = await host();
  const answer = await tell(token, "feat/a", [call(), call(more)]);
  expect(answer.status).toBe(422);
  expect(
    await admin.query(
      "SELECT 1 FROM nodrail.unanswered_calls WHERE workspace_id = $1",
      [w.id],
    ),
  ).toEqual([]);
});

test("refuses a request of no calls or too many", async () => {
  const { token } = await host();
  expect((await tell(token, "a", [])).status).toBe(422);
  const many = Array.from({ length: 101 }, () => call());
  expect((await tell(token, "a", many)).status).toBe(422);
});

test("a flood fills only its own machine's day, and holds up nothing else it reports", async () => {
  const { w, agent, token } = await host();
  await work(token, "feat/a", "qa", "pass");
  await admin.query(
    `INSERT INTO nodrail.unanswered_calls
       (workspace_id, environment_id, installation_id, agent_id, run_ref,
        event_digest, tool, operation, occurred_at)
     SELECT $1, $2, $3, $4, $5, encode(sha256(n::text::bytea), 'hex'),
            'shell', 'command.run', now()
     FROM generate_series(1, $6::int) n`,
    [
      w.id,
      w.environmentId,
      agent.installationId,
      agent.id,
      ref("feat/a"),
      UNANSWERED_CALLS_PER_DAY - 2,
    ],
  );
  const calls = [call(), call(), call(), call()];
  const answer = await tell(token, "feat/a", calls);
  // An answer, not an error: a hook would wait and send the same again.
  expect(answer).toEqual({ status: 200, json: { recorded: 2 } });
  // What it kept of them is still known, with no room left.
  expect((await tell(token, "feat/a", calls)).json).toEqual({ recorded: 2 });

  const shown = (await page(w.owner, w, "feat/a"))!.unanswered!;
  expect(shown.total).toBe(UNANSWERED_CALLS_PER_DAY);
  expect(shown.calls).toHaveLength(UNANSWERED_CALLS_SHOWN);
  await work(token, "feat/a", "qa", "pass");

  const other = await createAgent(w, "other");
  const otherToken = await issueToken(w, other);
  expect((await tell(otherToken, "feat/a", [call()])).json.recorded).toBe(1);
  // The next day has room again.
  await admin.query(
    `UPDATE nodrail.unanswered_calls SET received_at = now() - interval '25 hours'
     WHERE installation_id = $1`,
    [agent.installationId],
  );
  expect((await tell(token, "feat/a", [call()])).json.recorded).toBe(1);
});
