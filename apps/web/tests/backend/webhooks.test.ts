// Signed webhooks (J4): a published revision's `notifications` with
// `to: { webhook }` queue a signed delivery, in the producer's transaction,
// when a job attempt ends, a gate or budget holds a call, or a run is
// stopped. Deliveries go to a local receiver here (loopback allowed for the
// test only), with a stand-in resolver for names: never a real network.
import { createHmac, randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import {
  EVENT_ID_HEADER,
  SIGNATURE_HEADER,
  type WebhookEnvelope,
} from "@/contracts/v1/webhooks";
import { readWorkspace, withRuntime, withWorkspace } from "@/server/db/context";
import { recordLifecycle } from "@/server/modules/job-runs/ingest";
import { publishIntendedRevision } from "@/server/modules/inventory";
import { guardStopRun, stopRun } from "@/server/modules/stops";
import {
  createWebhook,
  deleteWebhook,
  listWebhooks,
  testWebhook,
} from "@/server/modules/webhooks";
import {
  deliverWebhooks,
  failUnsigned,
} from "@/server/notifications/webhook-delivery";
import {
  HOLD_EVENT_WINDOW_MS,
  holdEvent,
} from "@/server/notifications/webhook-events";
import { deliverNotifications } from "@/server/notifications/delivery";
import {
  RESPONSE_CAP_BYTES,
  webhookSender,
  type Resolver,
  type SendWebhook,
} from "@/server/notifications/webhook-sender";
import { urlProblem } from "@/server/notifications/webhook-address";
import { dispatch, ENV, publish, step } from "./runs-world";
import {
  addMember,
  admin,
  createAgent,
  createWorkspace,
  issueToken,
  useDatabase,
  type TestWorkspace,
} from "./world";

useDatabase();

beforeAll(() => {
  vi.stubEnv("WEBHOOK_SECRETS_KEY", "test-only-webhook-secrets-key-0123456789");
  vi.stubEnv("WEBHOOKS_ALLOW_LOCALHOST", "true");
});
afterAll(() => vi.unstubAllEnvs());

/** A local receiver: what it got, and how it answers. */
type Received = {
  headers: IncomingMessage["headers"];
  body: string;
  path: string;
};
let answer: (request: IncomingMessage, response: ServerResponse) => void;
const received: Received[] = [];
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk: Buffer) => (body += chunk.toString()));
  request.on("end", () => {
    received.push({ headers: request.headers, body, path: request.url ?? "" });
    answer(request, response);
  });
});
let port = 0;
beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((done) => server.close(() => done())));

const ok = (_: IncomingMessage, response: ServerResponse) =>
  response.writeHead(204).end();

const receiverUrl = (path: string) => `http://127.0.0.1:${port}/${path}`;

/** What reached the receiver at this path. */
const at = (path: string) =>
  received.filter((item) => item.path === `/${path}`);

const PROJECT_ID = "6a1f0c2e-1b3d-4e5f-8a9b-0c1d2e3f4a5b";
const REVISION = "c".repeat(64);

type Note = {
  name: string;
  event: string;
  where?: Record<string, unknown>;
  fields?: string[];
  webhook: string;
};

/** Publishes a project's revision with these notifications. */
const publishNotes = (
  w: TestWorkspace,
  notifications: Note[],
  { env = ENV, project = { id: PROJECT_ID, name: "desk" } } = {},
) =>
  withWorkspace(w.owner, w.id, (context) =>
    publishIntendedRevision(context, env, {
      project_id: project.id,
      project: project.name,
      revision: REVISION,
      files: [],
      notifications,
    }),
  );

/** An endpoint for the workspace, and the revision's notifications to it. */
async function wired(w: TestWorkspace, notes: Omit<Note, "webhook">[]) {
  const path = randomUUID();
  const { endpoint, secret } = await withWorkspace(w.owner, w.id, (context) =>
    createWebhook(context, { name: "ops", url: receiverUrl(path) }),
  );
  await publishNotes(
    w,
    notes.map((note) => ({ ...note, webhook: "ops" })),
  );
  return { endpoint, secret, path };
}

const rows = (w: TestWorkspace) =>
  admin.query(
    `SELECT id, kind, state, attempts, last_error, payload_safe, dedupe_key,
            available_at
     FROM nodrail.notification_outbox
     WHERE workspace_id = $1 AND channel = 'webhook' ORDER BY created_at`,
    [w.id],
  ) as Promise<
    {
      id: string;
      kind: string;
      state: string;
      attempts: number;
      last_error: string | null;
      payload_safe: {
        data: Record<string, unknown>;
        project?: { id: string; name: string } | null;
      };
      available_at: Date;
    }[]
  >;

const loopbackSender = (options: Parameters<typeof webhookSender>[0] = {}) =>
  webhookSender({ allowLoopback: true, ...options });

const deliver = (w: TestWorkspace, send: SendWebhook = loopbackSender()) =>
  deliverWebhooks({ send, workspaceId: w.id, batch: 50 });

/** Makes every queued row due now, as if its backoff had passed. */
const due = (w: TestWorkspace) =>
  admin.query(
    `UPDATE nodrail.notification_outbox SET available_at = clock_timestamp()
     WHERE workspace_id = $1 AND state = 'pending'`,
    [w.id],
  );

async function connected() {
  const w = await createWorkspace();
  const bot = await createAgent(w, "bot");
  return { w, bot, token: await issueToken(w, bot) };
}

const minutesAgo = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString();

const JOB_RUN = "job:fix-issue:ENG-7";
const lifecycle = (token: string, event: Record<string, unknown>) =>
  withRuntime(token, "actions:submit", (context) =>
    recordLifecycle(context, {
      run: { key: JOB_RUN },
      lifecycle: {
        job: "fix-issue",
        trigger: "manual",
        runner: "local",
        invocation: "0a1b2c3d",
        attempt: 1,
        ...event,
      },
    }),
  );
const finished = (token: string, overrides: Record<string, unknown> = {}) =>
  lifecycle(token, {
    event: "finished",
    at: minutesAgo(1),
    outcome: "failed",
    exit_code: 2,
    ...overrides,
  });

describe("endpoints", () => {
  test("the secret is shown once and kept sealed; people read only its hint", async () => {
    const w = await createWorkspace();
    const { endpoint, secret } = await withWorkspace(w.owner, w.id, (context) =>
      createWebhook(context, {
        name: "ops",
        url: "https://hooks.example.com/a",
      }),
    );
    expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(endpoint).toMatchObject({
      name: "ops",
      secretHint: secret.slice(-4),
    });
    const [stored] = await admin.query(
      `SELECT secret_sealed FROM nodrail.webhook_endpoints WHERE id = $1`,
      [endpoint.id],
    );
    expect(stored.secret_sealed).toMatch(/^v2:[0-9a-f]{8}:/);
    expect(stored.secret_sealed).not.toContain(secret.slice(6));
    // The app's own reads never see the sealed text.
    await expect(
      withWorkspace(w.owner, w.id, (context) =>
        context.manager.query(
          `SELECT secret_sealed FROM nodrail.webhook_endpoints`,
        ),
      ),
    ).rejects.toThrow(/permission denied/);
    const listed = await readWorkspace(w.owner, w.id, listWebhooks);
    expect(JSON.stringify(listed)).not.toContain(secret);
    expect(listed.configured).toBe(true);
    const [audit] = await admin.query(
      `SELECT decision_code FROM nodrail.audit_events
       WHERE workspace_id = $1 AND decision_code = 'webhook_created'`,
      [w.id],
    );
    expect(audit).toBeDefined();
  });

  test("only an admin manages them; names are unique while live; URLs are checked", async () => {
    const w = await createWorkspace();
    const viewer = await addMember(w, "viewer");
    await expect(
      withWorkspace(viewer, w.id, (context) =>
        createWebhook(context, {
          name: "ops",
          url: "https://hooks.example.com",
        }),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      readWorkspace(viewer, w.id, listWebhooks),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const make = (url: string, name = "ops") =>
      withWorkspace(w.owner, w.id, (context) =>
        createWebhook(context, { name, url }),
      );
    const { endpoint } = await make("https://hooks.example.com/a");
    await expect(make("https://hooks.example.com/b")).rejects.toMatchObject({
      code: "ALREADY_EXISTS",
    });
    for (const url of [
      "http://hooks.example.com/",
      "https://10.0.0.5/",
      "https://[::ffff:a00:5]/",
      "https://169.254.169.254/latest",
      "https://user:pass@hooks.example.com/",
    ])
      await expect(make(url, "other")).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
    // Loopback only where the deployment allows it.
    expect(urlProblem("http://127.0.0.1:9/", false)).toMatch(/https/);
    expect(urlProblem("https://localhost/", false)).toMatch(/localhost/);
    expect(urlProblem("http://127.0.0.1:9/", true)).toBeNull();
    // Deleted, the name is free again.
    await withWorkspace(w.owner, w.id, (context) =>
      deleteWebhook(context, endpoint.id),
    );
    await make("https://hooks.example.com/c");
  });

  test("a revision naming no live webhook, or a field no event has, is refused", async () => {
    const w = await createWorkspace();
    const note = { name: "failed", event: "job.attempt.finished" };
    for (const notifications of [
      [{ ...note, webhook: "nowhere" }],
      [{ ...note, fields: ["prompt"], webhook: "nowhere" }],
    ])
      await expect(publishNotes(w, notifications)).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
  });
});

describe("producers", () => {
  test("a job attempt's end queues one event, with the picked fields only", async () => {
    answer = ok;
    const { w, token } = await connected();
    const { path, secret } = await wired(w, [
      {
        name: "failed-jobs",
        event: "job.attempt.finished",
        where: { outcome: { in: ["failed", "timed_out"] } },
        fields: ["job", "outcome", "run", "keys.issue"],
      },
    ]);
    await lifecycle(token, {
      event: "started",
      at: minutesAgo(2),
      deadline: minutesAgo(-60),
    });
    // Only a shared key is ever on a run; one the notification doesn't pick
    // never leaves.
    await admin.query(
      `UPDATE nodrail.runs SET keys = '{"issue": "ENG-7", "team": "core"}'
       WHERE workspace_id = $1 AND key = $2`,
      [w.id, JOB_RUN],
    );
    expect(await rows(w)).toEqual([]);
    await finished(token);
    await finished(token);
    const [row, ...more] = await rows(w);
    expect(more).toEqual([]);
    expect(row).toMatchObject({
      kind: "job.attempt.finished",
      state: "pending",
    });
    expect(row!.payload_safe.data).toEqual({
      job: "fix-issue",
      outcome: "failed",
      run: JOB_RUN,
      keys: { issue: "ENG-7" },
    });

    expect(await deliver(w)).toMatchObject({ delivered: 1 });
    const [got] = at(path);
    const envelope = JSON.parse(got!.body) as WebhookEnvelope;
    expect(envelope).toMatchObject({
      version: 1,
      id: row!.id,
      type: "job.attempt.finished",
      workspace: `w-${w.id}`.slice(0, 40),
      environment: ENV,
      notification: "failed-jobs",
      data: row!.payload_safe.data,
    });
    expect(Object.keys(envelope).sort()).toEqual([
      "created_at",
      "data",
      "environment",
      "id",
      "notification",
      "project",
      "type",
      "version",
      "workspace",
    ]);
    expect(got!.body).not.toContain("core");
    expect(got!.body).not.toContain("exit_code");
    // Signed over "<t>.<body>" with the secret as shown.
    expect(got!.headers[EVENT_ID_HEADER.toLowerCase()]).toBe(row!.id);
    const signature = String(got!.headers[SIGNATURE_HEADER.toLowerCase()]);
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(signature)!;
    expect(Math.abs(Number(t) - Date.now() / 1000)).toBeLessThan(60);
    expect(v1).toBe(
      createHmac("sha256", secret).update(`${t}.${got!.body}`).digest("hex"),
    );
    expect((await rows(w))[0]).toMatchObject({
      state: "delivered",
      attempts: 1,
    });
  });

  test("an end its `where` doesn't match queues nothing", async () => {
    const { w, token } = await connected();
    await wired(w, [
      {
        name: "failed-jobs",
        event: "job.attempt.finished",
        where: { outcome: "failed" },
      },
    ]);
    await lifecycle(token, {
      event: "started",
      at: minutesAgo(2),
      deadline: minutesAgo(-60),
    });
    await finished(token, { outcome: "succeeded", exit_code: 0 });
    expect(await rows(w)).toEqual([]);
  });

  test("a gate holding a call queues gate.held once per run and gate", async () => {
    const { w, token } = await connected();
    await publish(w);
    await wired(w, [
      { name: "held", event: "gate.held", fields: ["gate", "agent", "run"] },
      { name: "budgets", event: "budget.reached", fields: ["budget"] },
    ]);
    const key = `feat/${randomUUID().slice(0, 8)}`;
    expect((await dispatch(token, "github", { key })).code).toBe("DENIED");
    expect((await dispatch(token, "github", { key })).code).toBe("DENIED");
    const queued = await rows(w);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      kind: "gate.held",
      payload_safe: {
        data: {
          gate: "Review before the pull request",
          agent: "bot",
          run: key,
        },
      },
    });
  });

  test("a budget holding a call queues budget.reached", async () => {
    const { w, token } = await connected();
    await publish(w);
    await wired(w, [
      { name: "budgets", event: "budget.reached", fields: ["budget", "agent"] },
    ]);
    const key = `feat/${randomUUID().slice(0, 8)}`;
    const id = `dev-${randomUUID().slice(0, 8)}`;
    await step(token, {
      run: { key },
      step: { id, agent: "dev" },
      event: "started",
    });
    const codes = [];
    for (let call = 0; call < 3; call += 1)
      codes.push(
        (await dispatch(token, "helper", { key, step: { id, agent: "dev" } }))
          .code,
      );
    expect(codes.at(-1)).toBe("DENIED");
    expect(await rows(w)).toMatchObject([
      {
        kind: "budget.reached",
        payload_safe: { data: { budget: "Builder step", agent: "bot" } },
      },
    ]);
  });

  test("a run stopped by a person queues run.stopped", async () => {
    const { w, token } = await connected();
    await publish(w);
    await wired(w, [
      {
        name: "stops",
        event: "run.stopped",
        fields: ["run", "by", "reason", "agent"],
      },
    ]);
    const key = `feat/${randomUUID().slice(0, 8)}`;
    await dispatch(token, "helper", { key });
    const [run] = await admin.query(
      `SELECT id FROM nodrail.runs WHERE workspace_id = $1 AND key = $2`,
      [w.id, key],
    );
    await withWorkspace(w.owner, w.id, (context) =>
      stopRun(context, ENV, run.id, { reason: "wrong branch" }),
    );
    expect(await rows(w)).toMatchObject([
      {
        kind: "run.stopped",
        payload_safe: {
          data: {
            run: key,
            by: "person",
            reason: "wrong branch",
            agent: "bot",
          },
        },
      },
    ]);
  });
});

test("a loop guard stopping a run queues run.stopped by the guard, once", async () => {
  const { w, token } = await connected();
  await wired(w, [
    {
      name: "stops",
      event: "run.stopped",
      where: { by: "guard" },
      fields: ["run", "guard"],
    },
  ]);
  const key = `feat/${randomUUID().slice(0, 8)}`;
  const stop = () =>
    withRuntime(token, "decisions:write", (context) =>
      guardStopRun(context, {
        run: key,
        guard: "no-repeats",
        reason: "same input 5 times",
      }),
    );
  await stop();
  await stop();
  expect(await rows(w)).toMatchObject([
    {
      kind: "run.stopped",
      payload_safe: { data: { run: key, guard: "no-repeats" } },
    },
  ]);
});

describe("delivery", () => {
  /** A workspace with one event queued to the receiver at a fresh path. */
  async function queued() {
    const { w, token } = await connected();
    const wiring = await wired(w, [
      { name: "all", event: "job.attempt.finished", fields: ["job"] },
    ]);
    await lifecycle(token, {
      event: "started",
      at: minutesAgo(2),
      deadline: minutesAgo(-60),
    });
    await finished(token);
    return { w, ...wiring };
  }

  test("a failing receiver is retried with backoff, then the delivery fails", async () => {
    answer = (_, response) => response.writeHead(500).end("nope");
    const { w, path } = await queued();
    expect(await deliver(w)).toMatchObject({ retried: 1 });
    let [row] = await rows(w);
    expect(row).toMatchObject({
      state: "pending",
      attempts: 1,
      last_error: "http_500",
    });
    const wait = row!.available_at.getTime() - Date.now();
    expect(wait).toBeGreaterThan(50_000);
    expect(wait).toBeLessThan(70_000);
    // Not due yet: nothing is sent.
    expect(await deliver(w)).toEqual({ delivered: 0, retried: 0, dropped: 0 });
    for (let attempt = 2; attempt <= 5; attempt += 1) {
      await due(w);
      await deliver(w);
    }
    [row] = await rows(w);
    expect(row).toMatchObject({ state: "failed", attempts: 5 });
    const sent = at(path);
    expect(sent).toHaveLength(5);
    // The same event every time: one id, so a receiver drops repeats.
    expect(
      new Set(sent.map((item) => item.headers["nodrail-event-id"])).size,
    ).toBe(1);
    answer = ok;
  });

  test("a redirect is a failure, never followed", async () => {
    const elsewhere = randomUUID();
    answer = (_, response) =>
      response.writeHead(302, { location: receiverUrl(elsewhere) }).end();
    const { w, path } = await queued();
    await deliver(w);
    expect((await rows(w))[0]).toMatchObject({ last_error: "redirect" });
    expect(at(path)).toHaveLength(1);
    expect(at(elsewhere)).toEqual([]);
    answer = ok;
  });

  test("a receiver that doesn't answer in time is a timeout", async () => {
    const held: ServerResponse[] = [];
    answer = (_, response) => void held.push(response);
    const { w } = await queued();
    await deliver(w, loopbackSender({ timeoutMs: 200 }));
    expect((await rows(w))[0]).toMatchObject({
      state: "pending",
      last_error: "timeout",
    });
    for (const response of held) response.destroy();
    answer = ok;
  });

  test("a large answer is read only up to the cap", async () => {
    let written = 0;
    answer = (_, response) => {
      response.writeHead(200);
      const chunk = Buffer.alloc(16 * 1024, 97);
      const more = () => {
        while (written < 4 * 1024 * 1024 && !response.destroyed) {
          written += chunk.length;
          if (!response.write(chunk)) return response.once("drain", more);
        }
        response.end();
      };
      more();
    };
    const { w } = await queued();
    expect(await deliver(w)).toMatchObject({ delivered: 1 });
    expect(written).toBeLessThan(4 * 1024 * 1024);
    expect(written).toBeGreaterThan(RESPONSE_CAP_BYTES);
    answer = ok;
  });

  test("private addresses are refused at send, rebinding included", async () => {
    answer = ok;
    const { w, path } = await queued();
    // The endpoint is a name now; what it resolves to is checked each time.
    await admin.query(
      `UPDATE nodrail.webhook_endpoints SET url = $2 WHERE workspace_id = $1`,
      [w.id, `http://hook.localhost:${port}/${path}`],
    );
    let answers = ["10.0.0.5"];
    const resolve: Resolver = (_, done) =>
      done(
        null,
        answers.map((address) => ({
          address,
          family: address.includes(":") ? 6 : 4,
        })),
      );
    const send = loopbackSender({ resolve });
    await deliver(w, send);
    expect((await rows(w))[0]).toMatchObject({ last_error: "refused_address" });
    // One private address among public ones is enough to refuse.
    answers = ["93.184.216.34", "fd00::1"];
    await due(w);
    await deliver(w, send);
    expect((await rows(w))[0]).toMatchObject({ last_error: "refused_address" });
    expect(at(path)).toEqual([]);
    // It resolves to the receiver: delivered...
    answers = ["127.0.0.1"];
    await due(w);
    expect(await deliver(w, send)).toMatchObject({ delivered: 1 });
    expect(at(path)).toHaveLength(1);
    // ...and the same name, rebound to a private address, is refused.
    await withWorkspace(w.owner, w.id, async (context) => {
      const [endpoint] = (await listWebhooks(context)).endpoints;
      await testWebhook(context, endpoint!.id);
    });
    answers = ["169.254.169.254"];
    await deliver(w, send);
    const test = (await rows(w)).find((row) => row.kind === "webhook.test");
    expect(test).toMatchObject({ last_error: "refused_address" });
    expect(at(path)).toHaveLength(1);
    // A literal private address is refused before any connection.
    await admin.query(
      `UPDATE nodrail.webhook_endpoints SET url = 'https://10.1.2.3/x' WHERE workspace_id = $1`,
      [w.id],
    );
    await due(w);
    await deliver(w, send);
    expect(
      (await rows(w)).find((row) => row.kind === "webhook.test"),
    ).toMatchObject({
      last_error: "refused_url",
    });
  });

  test("deleting the endpoint drops what was queued for it", async () => {
    answer = ok;
    const { w, endpoint, path } = await queued();
    await withWorkspace(w.owner, w.id, (context) =>
      deleteWebhook(context, endpoint.id),
    );
    expect((await rows(w))[0]).toMatchObject({ state: "dropped" });
    expect(await deliver(w)).toEqual({ delivered: 0, retried: 0, dropped: 0 });
    expect(at(path)).toEqual([]);
    const [stored] = await admin.query(
      `SELECT secret_sealed, deleted_at FROM nodrail.webhook_endpoints WHERE id = $1`,
      [endpoint.id],
    );
    expect(stored).toMatchObject({ secret_sealed: null });
    expect(stored.deleted_at).not.toBeNull();
    expect(
      (await readWorkspace(w.owner, w.id, listWebhooks)).endpoints,
    ).toEqual([]);
  });

  test("a test event is signed and shown with the endpoint's deliveries", async () => {
    answer = ok;
    const w = await createWorkspace();
    const { endpoint, path } = await wired(w, []);
    await withWorkspace(w.owner, w.id, (context) =>
      testWebhook(context, endpoint.id),
    );
    await deliver(w);
    const [got] = at(path);
    expect(JSON.parse(got!.body)).toMatchObject({
      type: "webhook.test",
      workspace: `w-${w.id}`.slice(0, 40),
      notification: null,
    });
    const listed = await readWorkspace(w.owner, w.id, listWebhooks);
    expect(listed.endpoints[0]!.deliveries).toMatchObject([
      { type: "webhook.test", state: "delivered", attempts: 1 },
    ]);
  });
});

/** The workspace's environment with this slug. */
const environmentOf = async (w: TestWorkspace, slug: string) =>
  (
    (await admin.query(
      `SELECT id FROM nodrail.environments WHERE workspace_id = $1 AND slug = $2`,
      [w.id, slug],
    )) as { id: string }[]
  )[0]!.id;

/** A gate's hold, as a producer reports it, in this environment. */
const hold = (
  w: TestWorkspace,
  environmentId: string,
  at = Date.now(),
  run = "feat/one",
) =>
  withWorkspace(w.owner, w.id, (context) =>
    holdEvent(
      { ...context, environmentId },
      { kind: "gate", name: "Review" },
      { agent: "bot", run, at },
    ),
  );

const gateNote = { name: "held", event: "gate.held", fields: ["gate", "run"] };

describe("one event per environment, project and time", () => {
  test("the same hold in staging and production sends one each", async () => {
    const w = await createWorkspace();
    await wired(w, [gateNote]);
    await publishNotes(w, [{ ...gateNote, webhook: "ops" }], {
      env: "production",
    });
    const at = Date.now();
    expect(await hold(w, w.environmentId, at)).toBe(1);
    expect(await hold(w, await environmentOf(w, "production"), at)).toBe(1);
    // The same again in either is the same event.
    expect(await hold(w, w.environmentId, at)).toBe(0);
    const queued = await rows(w);
    expect(queued.map((row) => row.payload_safe)).toMatchObject([
      { environment: "development" },
      { environment: "production" },
    ]);
  });

  test("two projects' notifications of the same name to one webhook each send", async () => {
    const w = await createWorkspace();
    await wired(w, [gateNote]);
    const other = { id: "7b2f1d3e-2c4e-4f6a-9b0c-1d2e3f4a5b6c", name: "api" };
    await publishNotes(w, [{ ...gateNote, webhook: "ops" }], {
      project: other,
    });
    expect(await hold(w, w.environmentId)).toBe(2);
    const projects = (await rows(w)).map(
      (row) => row.payload_safe.project!.name,
    );
    expect(projects.sort()).toEqual(["api", "desk"]);
  });

  test("holds bucket on their own time; a late upload's old hold sends nothing", async () => {
    const w = await createWorkspace();
    await wired(w, [gateNote]);
    const now = Date.now();
    expect(await hold(w, w.environmentId, now - 6 * 60_000)).toBe(1);
    expect(await hold(w, w.environmentId, now)).toBe(1);
    expect(
      await hold(w, w.environmentId, now - HOLD_EVENT_WINDOW_MS - 60_000),
    ).toBe(0);
    expect(await rows(w)).toHaveLength(2);
  });
});

describe("tenants", () => {
  test("a workspace can't name, change, read or deliver another's webhooks", async () => {
    answer = ok;
    const a = await createWorkspace();
    const b = await createWorkspace();
    const { endpoint, path } = await wired(b, [gateNote]);
    expect(await hold(b, b.environmentId)).toBe(1);
    // A's revision can't name B's webhook.
    await expect(
      publishNotes(a, [{ ...gateNote, webhook: "ops" }]),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    for (const change of [deleteWebhook, testWebhook] as ((
      context: Parameters<typeof deleteWebhook>[0],
      id: string,
    ) => Promise<unknown>)[])
      await expect(
        withWorkspace(a.owner, a.id, (context) => change(context, endpoint.id)),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    // A's people see none of B's endpoints or deliveries, even reading the
    // tables directly.
    expect(
      (await readWorkspace(a.owner, a.id, listWebhooks)).endpoints,
    ).toEqual([]);
    await readWorkspace(a.owner, a.id, async (context) => {
      expect(
        await context.manager.query(
          `SELECT id FROM nodrail.notification_outbox WHERE workspace_id = $1`,
          [b.id],
        ),
      ).toEqual([]);
      expect(
        await context.manager.query(
          `SELECT id FROM nodrail.webhook_endpoints WHERE workspace_id = $1`,
          [b.id],
        ),
      ).toEqual([]);
    });
    // Delivering A's queue leaves B's alone.
    expect(await deliver(a)).toEqual({ delivered: 0, retried: 0, dropped: 0 });
    expect((await rows(b))[0]).toMatchObject({ state: "pending", attempts: 0 });
    expect(at(path)).toEqual([]);
  });
});

describe("channels", () => {
  test("the email deliverer never takes a webhook row, nor the webhook one an email", async () => {
    const w = await createWorkspace();
    await wired(w, [gateNote]);
    expect(await hold(w, w.environmentId)).toBe(1);
    await admin.query(
      `INSERT INTO nodrail.notification_outbox
         (workspace_id, kind, channel, recipient_user_id, recipient_email,
          payload_safe, dedupe_key)
       VALUES ($1, 'integration_stale', 'email', $2, $3, '{}', $4)`,
      [w.id, w.owner.userId, w.owner.email, `email:${randomUUID()}`],
    );
    const emails: string[] = [];
    await deliverNotifications({
      send: ({ to }) => {
        emails.push(to);
        return Promise.resolve();
      },
      origin: "https://app.example",
      batch: 100,
      workspaceId: w.id,
    });
    const webhooks: string[] = [];
    await deliverWebhooks({
      send: ({ envelope }) => {
        webhooks.push(envelope.type);
        return Promise.resolve();
      },
      batch: 100,
      workspaceId: w.id,
    });
    expect(webhooks).toEqual(["gate.held"]);
    const states = await admin.query(
      `SELECT channel, attempts FROM nodrail.notification_outbox
       WHERE workspace_id = $1 ORDER BY channel`,
      [w.id],
    );
    // Each row was tried once, by its own deliverer.
    expect(states).toEqual([
      { channel: "email", attempts: 1 },
      { channel: "webhook", attempts: 1 },
    ]);
    expect(emails.every((to) => to === w.owner.email)).toBe(true);
  });
});

describe("without a signing key", () => {
  test("a malformed key gives up on nothing: deliveries wait, and it is logged", async () => {
    const w = await createWorkspace();
    await wired(w, [gateNote]);
    expect(await hold(w, w.environmentId)).toBe(1);
    await admin.query(
      `UPDATE nodrail.notification_outbox
       SET created_at = clock_timestamp() - interval '25 hours'
       WHERE workspace_id = $1`,
      [w.id],
    );
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv(
      "WEBHOOK_SECRETS_KEY",
      "test-only-webhook-secrets-key-0123456789,short",
    );
    try {
      expect(await deliverWebhooks({ workspaceId: w.id })).toEqual({
        delivered: 0,
        retried: 0,
        dropped: 0,
      });
      expect((await rows(w))[0]).toMatchObject({
        state: "pending",
        attempts: 0,
      });
      expect(String(logged.mock.calls[0]?.[0])).toMatch(
        /WEBHOOK_SECRETS_KEY has a key shorter than 32 characters/,
      );
      expect(JSON.stringify(logged.mock.calls)).not.toContain('short"');
    } finally {
      logged.mockRestore();
      vi.stubEnv(
        "WEBHOOK_SECRETS_KEY",
        "test-only-webhook-secrets-key-0123456789",
      );
    }
  });

  test("nothing is sent, and what waited a day fails as not configured", async () => {
    const w = await createWorkspace();
    await wired(w, [gateNote]);
    expect(await hold(w, w.environmentId)).toBe(1);
    vi.stubEnv("WEBHOOK_SECRETS_KEY", "");
    try {
      await deliverWebhooks({ workspaceId: w.id });
      expect((await rows(w))[0]).toMatchObject({
        state: "pending",
        attempts: 0,
      });
      await admin.query(
        `UPDATE nodrail.notification_outbox
         SET created_at = clock_timestamp() - interval '25 hours'
         WHERE workspace_id = $1`,
        [w.id],
      );
      await deliverWebhooks({ workspaceId: w.id });
      expect((await rows(w))[0]).toMatchObject({
        state: "failed",
        last_error: "not_configured",
      });
      expect(await failUnsigned({ workspaceId: w.id })).toBe(0);
    } finally {
      vi.stubEnv(
        "WEBHOOK_SECRETS_KEY",
        "test-only-webhook-secrets-key-0123456789",
      );
    }
  });
});

test("an endpoint takes ten test events a minute", async () => {
  const w = await createWorkspace();
  const { endpoint } = await wired(w, []);
  const send = () =>
    withWorkspace(w.owner, w.id, (context) =>
      testWebhook(context, endpoint.id),
    );
  for (let sent = 0; sent < 10; sent += 1) await send();
  await expect(send()).rejects.toMatchObject({ code: "RATE_LIMITED" });
});
