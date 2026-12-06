// Receipt text is local first: a contract marks free text `share: cloud`,
// the project opts in, and only then does that text leave, redacted and
// capped. Fixed receipts keep `reason` and `lesson` in the local ledger only.
// The listing reads the ledger with no connection.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { decisionSink, type Queued } from "../src/decision-report";
import {
  decisionDestination,
  decisionFolder,
} from "../src/decision-destination";
import { record } from "../src/ledger";
import { parseReceipt } from "../src/receipts";
import { listReceipts, parseSince, readRuns } from "../src/run-ledger";
import { finishedEvent } from "../src/run-steps";
import type { RunEvent } from "../src/runs";
import { characters } from "../src/shapes/limits";
import { runEventSpan } from "../src/reporting-spans";
import {
  SHARED_TEXT,
  checkedReceipt,
  cloudValue,
  compileContracts,
  projectShape,
  projectValue,
  readCheckedReceipt,
  type ReceiptContract,
} from "../src/shapes/index";
import { hasContracts } from "../src/policies";
import { compilePolicies } from "../src/yaml";
import { queued } from "./support/queue.ts";
import { sendDecisionQueue } from "../src/decision-sender";
import {
  FALLBACK_TTL_MS,
  rememberFallback,
  usesFallback,
} from "../src/sender-fallbacks";
import { readStatus } from "../src/telemetry";

const SHAPE = {
  properties: {
    verdict: { values: ["ship", "fix-first"], role: "verdict" },
    findings: {
      role: "findings",
      properties: { blocker: { type: "integer", min: 0 } },
    },
    summary: { type: "string", max: 1000, share: "cloud" },
    notes: { type: "list", of: { type: "string" }, optional: true },
    lessons: {
      type: "list",
      of: { type: "string" },
      share: "cloud",
      optional: true,
    },
    private: { type: "string", optional: true },
    area: { values: ["api", "ui"], optional: true },
    checks: {
      optional: true,
      properties: {
        ran: { type: "integer", min: 0 },
        why: { type: "string", share: "cloud" },
        how: { type: "string", optional: true },
      },
    },
    token: {
      type: "string",
      optional: true,
      classification: "secret",
    },
  },
};

function reviewerContract(shape: object = SHAPE): ReceiptContract {
  const result = compilePolicies([
    {
      name: "rules.yaml",
      text: `- required_engine_version: 4
- contracts:
    shapes:
      reviewer-result: ${JSON.stringify(shape)}
    receipts:
      reviewer: { shape: reviewer-result }
- rule: Start subagents
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow
`,
    },
  ]);
  if (!result.ok || !hasContracts(result.document))
    throw new Error(JSON.stringify(result));
  return result.document.receipts.reviewer!;
}

const issuesOf = (shape: object) =>
  compileContracts({ manifest: { shapes: { x: shape } } }).issues.map(
    ({ code, path }) => `${code} ${path.join(".")}`,
  );

describe("share in the grammar", () => {
  test("share: cloud is kept on text; share: local and silence resolve alike, digest included", () => {
    const digest = (summary: object) =>
      compileContracts({
        manifest: { shapes: { x: { properties: { summary } } } },
      }).contracts!.shapes.x!;
    const silent = digest({ type: "string" });
    expect(digest({ type: "string", share: "local" })).toEqual(silent);
    const shared = digest({ type: "string", share: "cloud" });
    expect(shared.shape.properties.summary).toMatchObject({ share: "cloud" });
    expect(shared.contract).not.toBe(silent.contract);
    expect(silent.shape.properties.summary).not.toHaveProperty("share");
  });

  test("share: cloud goes on free text only, never on a classified value or a list's item", () => {
    expect(
      issuesOf({ properties: { a: { values: ["x"], share: "cloud" } } }),
    ).toEqual(["share-type nodrail.yaml.shapes.x.properties.a.share"]);
    expect(
      issuesOf({
        properties: {
          a: { type: "string", classification: "pii", share: "cloud" },
        },
      }),
    ).toEqual(["share-classified nodrail.yaml.shapes.x.properties.a.share"]);
    expect(
      issuesOf({
        properties: {
          a: {
            classification: "secret",
            properties: { b: { type: "string", share: "cloud" } },
          },
        },
      }),
    ).toEqual(["share-classified nodrail.yaml.shapes.x.properties.a.b.share"]);
    expect(
      issuesOf({
        properties: {
          a: { type: "list", of: { type: "string", share: "cloud" } },
        },
      }),
    ).toEqual(["grammar nodrail.yaml.shapes.x.properties.a.of.share"]);
  });
});

const VALUE = {
  verdict: "ship",
  findings: { blocker: 0 },
  summary: "Fixed the retry loop. Bearer abcdefghijklmnop1234 was in the log",
  notes: ["only for me"],
  lessons: ["check the empty queue first"],
  private: "the customer is Acme",
  area: "api",
  checks: { ran: 3, why: "flaky", how: "by hand" },
  token: "hunter2",
};

describe("what may leave the machine", () => {
  test("team-defined dimensions keep their types and follow the receipt projection", () => {
    const { shape } = reviewerContract({
      properties: {
        outcome: { values: ["ready", "waiting"], role: "verdict" },
        issue: { type: "string", report: true, share: "cloud" },
        case: { type: "integer", report: true },
        queue_count: { type: "integer", report: false },
        customer_ref: { type: "string", classification: "pii" },
      },
    });
    const value = {
      outcome: "ready",
      issue: "B",
      case: 1234,
      queue_count: 9,
      customer_ref: "customer",
    };
    const projection = projectShape(shape);
    expect(projectValue(projection, cloudValue(shape, value, false))).toEqual({
      outcome: "ready",
      case: 1234,
    });
    expect(projectValue(projection, cloudValue(shape, value, true))).toEqual({
      outcome: "ready",
      issue: "B",
      case: 1234,
    });
  });

  test("without the project's opt-in no free text leaves, and nothing classified ever does", () => {
    const { shape } = reviewerContract();
    expect(cloudValue(shape, VALUE, false)).toEqual({
      verdict: "ship",
      findings: { blocker: 0 },
      area: "api",
      checks: { ran: 3 },
    });
  });

  test("with it, only text marked share: cloud leaves, redacted", () => {
    const { shape } = reviewerContract();
    const sent = cloudValue(shape, VALUE, true);
    expect(sent).toEqual({
      verdict: "ship",
      findings: { blocker: 0 },
      summary: "Fixed the retry loop. Bearer [redacted] was in the log",
      lessons: ["check the empty queue first"],
      area: "api",
      checks: { ran: 3, why: "flaky" },
    });
    expect(JSON.stringify(sent)).not.toMatch(
      /Acme|only for me|hunter2|by hand/,
    );
    // Undeclared keys are the agent's words too.
    expect(
      cloudValue(shape, { ...VALUE, extra: "x" }, true),
    ).not.toHaveProperty("extra");
  });

  test("a field is capped at 500 characters and a receipt at 2 KB of text, and doing it twice changes nothing", () => {
    const { shape } = reviewerContract();
    const long = {
      ...VALUE,
      summary: "é".repeat(900),
      lessons: Array.from({ length: 10 }, (_, i) => `${i}`.repeat(400)),
    };
    const sent = cloudValue(shape, long, true);
    const summary = sent.summary as string;
    expect(characters(summary)).toBe(SHARED_TEXT.field);
    expect(summary.endsWith("…")).toBe(true);
    // The budget ran out in the lessons: the later text didn't fit.
    expect(sent.checks).toEqual({ ran: 3 });
    const text = [summary, ...(sent.lessons as string[])];
    const bytes = new TextEncoder().encode(text.join("")).length;
    expect(bytes).toBeLessThanOrEqual(SHARED_TEXT.receipt);
    expect((sent.lessons as string[]).length).toBeLessThan(10);
    expect(cloudValue(shape, sent, true)).toEqual(sent);
  });
});

describe("a checked receipt, sent and read again", () => {
  test("a valid receipt keeps its verdict in Cloud though its required text stayed home", () => {
    const contract = reviewerContract();
    const sent = checkedReceipt(
      { contract: contract.contract, state: "valid", value: VALUE, issues: [] },
      contract.shape,
      false,
    );
    expect(sent.value).not.toHaveProperty("summary");
    expect(readCheckedReceipt(sent, contract)).toMatchObject({
      state: "valid",
      verdict: "ship",
      findings: 0,
    });
  });

  test("Cloud checks again what it can: a verdict outside the contract, another revision or an extra key is invalid", () => {
    const contract = reviewerContract();
    const valid = checkedReceipt(
      { contract: contract.contract, state: "valid", value: VALUE, issues: [] },
      contract.shape,
      true,
    );
    expect(
      readCheckedReceipt(
        { ...valid, value: { ...valid.value, verdict: "yolo" } },
        contract,
      ),
    ).toMatchObject({ state: "invalid", issues: [{ path: "verdict" }] });
    expect(
      readCheckedReceipt(
        { ...valid, contract: `sha256:${"0".repeat(64)}` },
        contract,
      ),
    ).toMatchObject({ state: "invalid", issues: [{ code: "contract" }] });
    expect(
      readCheckedReceipt(
        { ...valid, value: { ...valid.value, chat: "hi" } },
        contract,
      ),
    ).toMatchObject({ state: "invalid", issues: [{ path: "chat" }] });
  });

  test("an invalid one keeps its issues by declared path only: an undeclared key is the agent's words", () => {
    const contract = reviewerContract();
    const sent = checkedReceipt(
      {
        contract: contract.contract,
        state: "invalid",
        value: null,
        issues: [
          { path: "summary", code: "too-long" },
          { path: "secret_plan_to_ship", code: "unknown" },
        ],
      },
      contract.shape,
      true,
    );
    expect(sent.issues).toEqual([
      { path: "summary", code: "too-long" },
      { path: "(value)", code: "unknown" },
    ]);
    expect(readCheckedReceipt(sent, contract)).toMatchObject({
      state: "invalid",
      issues: sent.issues,
    });
    expect(
      readCheckedReceipt({ ...sent, state: "missing", issues: [] }, contract),
    ).toMatchObject({ state: "missing", issues: [{ code: "not-final" }] });
  });
});

describe("fixed receipts' notes", () => {
  const MESSAGE =
    "Done.\n\n```nodrail-receipt\nverdict: pass\nfindings: [correctness]\nreason: the retry loop never ended\nlesson: '  check the empty case first  '\n```";

  test("reason and lesson are read and kept in the ledger's event, nowhere else", () => {
    expect(parseReceipt(MESSAGE)).toEqual({
      verdict: "pass",
      findings: ["correctness"],
      usage: {},
      reason: "the retry loop never ended",
      lesson: "check the empty case first",
    });
    // Notes that aren't text are no notes, and never cost the verdict.
    expect(
      parseReceipt(
        "```nodrail-receipt\nverdict: pass\nreason: 5\nlesson: [a]\n```",
      ),
    ).toEqual({ verdict: "pass", findings: [], usage: {} });
    const result = compilePolicies([
      {
        name: "rules.yaml",
        text: "- rule: Edit\n  tool: files\n  operation: write\n  resource: { kind: path, match: any }\n  effect: allow\n",
      },
    ]);
    if (!result.ok) throw new Error("rules");
    const event = finishedEvent({
      document: result.document,
      step: { id: "s1", agent: "qa" },
      message: MESSAGE,
      via: "stop",
      at: "2026-12-01T10:00:00.000Z",
      cwd: tmpdir(),
    });
    expect(event).toMatchObject({
      reason: "the retry loop never ended",
      lesson: "check the empty case first",
    });
    const span = JSON.stringify(
      runEventSpan({ run: "r", event, host: "claude-code", machine: "m" }),
    );
    expect(span).not.toContain("retry loop");
    expect(span).not.toContain("empty case");
  });
});

const CONTRACT_RULES = `- required_engine_version: 4
- contracts:
    shapes:
      reviewer-result:
        properties:
          verdict: { values: [ship, fix-first], role: verdict }
          summary: { type: string, share: cloud }
          private: { type: string, optional: true }
    receipts:
      reviewer: { shape: reviewer-result }
- rule: Start subagents
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow
`;

function sinkFor(shareText: boolean | undefined) {
  const dir = mkdtempSync(join(tmpdir(), "nodrail-receipt-text-"));
  const file = join(dir, "connect.json");
  writeFileSync(
    file,
    JSON.stringify({
      url: "http://127.0.0.1:9",
      workspace: "acme",
      environment: "development",
      decide: "local",
      credential: { fromEnv: "NODRAIL_CREDENTIAL" },
    }),
  );
  const env = {
    NODRAIL_CREDENTIAL: "ndr_000000000000_secret",
    NODRAIL_URL: "http://127.0.0.1:9",
  };
  const folder = decisionFolder(
    dir,
    file,
    decisionDestination(file, env).binding,
  );
  mkdirSync(folder, { recursive: true });
  // Holding the sender's lock keeps the queue on disk for the test to read.
  writeFileSync(join(folder, "sending"), "1");
  const result = compilePolicies([
    { name: "rules.yaml", text: CONTRACT_RULES },
  ]);
  if (!result.ok) throw new Error(JSON.stringify(result));
  const sink = decisionSink({
    file,
    env,
    host: "claude-code",
    document: result.document,
    self: ["/nonexistent"],
    warn: () => undefined,
    home: dir,
    shareText,
  })!;
  const finish = (body: string, issue?: string) => {
    const event = finishedEvent({
      document: result.document,
      step: { id: "s1", agent: "reviewer" },
      message: `Done.\n\n\`\`\`nodrail-receipt\n${body}\n\`\`\``,
      via: "stop",
      at: new Date().toISOString(),
      cwd: dir,
    });
    sink.step(
      "run-1",
      event,
      { message: body, via: "stop" },
      issue ? { issue } : null,
    );
    return event;
  };
  const entries = () => Promise.resolve(queued(folder) as Queued[]);
  return { finish, queued: entries, folder, file, env };
}

const RECEIPT =
  "verdict: ship\nsummary: fixed it with token=abc123secret\nprivate: Acme's outage";

describe("the connected hook's step report", () => {
  test("opted out: the checked reading goes, with no text at all", async () => {
    const { finish, queued } = sinkFor(undefined);
    const event = finish(RECEIPT);
    expect(event.receipt?.value).toMatchObject({ private: "Acme's outage" });
    const [entry] = await queued();
    expect(entry).toMatchObject({
      type: "step",
      item: {
        receipt: {
          checked: {
            state: "valid",
            value: { verdict: "ship" },
            issues: [],
          },
        },
      },
    });
    const text = JSON.stringify(await queued());
    expect(text).not.toMatch(/fixed it|Acme|abc123secret|nodrail-receipt/);
  });

  test("opted in: only shared text goes, redacted", async () => {
    const { finish, queued } = sinkFor(true);
    finish(RECEIPT);
    const [entry] = await queued();
    expect(entry).toMatchObject({
      item: {
        receipt: {
          checked: {
            value: {
              verdict: "ship",
              summary: "fixed it with token=[redacted]",
            },
          },
        },
      },
    });
    expect(JSON.stringify(entry)).not.toMatch(/Acme|abc123secret/);
  });

  test("an invalid receipt sends its issues, never its words", async () => {
    const { finish, queued } = sinkFor(true);
    finish("verdict: ship\nprivate: Acme\nbudget_for_acme: 5");
    const [entry] = await queued();
    expect(entry).toMatchObject({
      item: { receipt: { checked: { state: "invalid", value: null } } },
    });
    expect(JSON.stringify(entry)).not.toMatch(/Acme|acme/);
  });
});

describe("listing the ledger's receipts", () => {
  const at = (minutes: number) =>
    new Date(
      Date.parse("2026-12-01T12:00:00Z") - minutes * 60_000,
    ).toISOString();
  const finished = (
    agent: string,
    minutes: number,
    verdict: string | null,
    extra: object = {},
  ): RunEvent => ({
    type: "step.finished",
    step: `${agent}-${minutes}`,
    agent,
    at: at(minutes),
    verdict,
    findings: [],
    usage: {},
    ...extra,
  });

  function ledger() {
    const directory = mkdtempSync(join(tmpdir(), "nodrail-receipt-list-"));
    record(
      directory,
      "repo/feat-a",
      finished("qa", 30, "pass", { reason: "all green" }),
    );
    record(directory, "repo/feat-a", {
      type: "step.started",
      step: "x",
      agent: "qa",
      at: at(29),
    });
    record(
      directory,
      "repo/feat-a",
      finished("reviewer", 10, "fail", { lesson: "read the diff" }),
    );
    record(directory, "repo/feat-b", finished("qa", 3 * 24 * 60, null));
    record(directory, "repo/feat-b", finished("qa", 20 * 24 * 60, "pass"));
    return readRuns(directory);
  }

  test("newest first, with each receipt's notes", () => {
    const listed = listReceipts(ledger());
    expect(listed.map((item) => `${item.agent} ${item.verdict}`)).toEqual([
      "reviewer fail",
      "qa pass",
      "qa null",
      "qa pass",
    ]);
    expect(listed[0]).toMatchObject({
      run: "repo/feat-a",
      lesson: "read the diff",
      reason: null,
      state: null,
      value: null,
    });
    expect(listed[1]).toMatchObject({ reason: "all green" });
  });

  test("by agent, verdict (none: no verdict), time and count", () => {
    const runs = ledger();
    const now = new Date("2026-12-01T12:00:00Z");
    const steps = (filters: Parameters<typeof listReceipts>[1]) =>
      listReceipts(runs, filters).map((item) => item.step);
    expect(steps({ agent: "QA" })).toEqual(["qa-30", "qa-4320", "qa-28800"]);
    expect(steps({ verdict: "none" })).toEqual(["qa-4320"]);
    expect(steps({ verdict: "pass", since: parseSince("7d", now) })).toEqual([
      "qa-30",
    ]);
    expect(steps({ since: parseSince("2026-11-25", now) })).toHaveLength(3);
    expect(steps({ limit: 1 })).toEqual(["reviewer-10"]);
  });

  test("a time it can't read is an error, as on the control plane", () => {
    expect(() => parseSince("last week")).toThrow("isn't a time");
    expect(() => parseSince("7w")).toThrow();
    expect(() => parseSince("1000d")).toThrow();
    expect(() => parseSince("367d")).toThrow("more than 366 days");
    expect(() => parseSince("366d")).not.toThrow();
  });

  test("newest first whatever order the ledger holds them in", () => {
    const listed = listReceipts(
      [
        {
          run: "r",
          events: [
            finished("qa", 1, "pass"),
            finished("qa", 30, "fail"),
            finished("qa", 10, "pass"),
          ],
        },
      ],
      { limit: 2 },
    );
    expect(listed.map((item) => item.step)).toEqual(["qa-1", "qa-10"]);
  });
});

describe("what Cloud checks again, and what it lets go", () => {
  test("text of the wrong kind is never shared, and is invalid when checked", () => {
    const contract = reviewerContract();
    expect(
      cloudValue(
        contract.shape,
        {
          ...VALUE,
          summary: ["looks", "like", "a", "list"],
          lessons: ["ok", 5],
        },
        true,
      ),
    ).not.toMatchObject({ summary: expect.anything() });
    expect(
      cloudValue(contract.shape, { ...VALUE, lessons: ["ok", 5] }, true),
    ).not.toHaveProperty("lessons");
    const valid = (value: Record<string, unknown>) =>
      readCheckedReceipt(
        { contract: contract.contract, state: "valid", value, issues: [] },
        contract,
      );
    expect(valid({ ...VALUE, summary: ["a"] })).toMatchObject({
      state: "invalid",
      issues: [{ path: "summary", code: "type" }],
    });
    expect(valid({ ...VALUE, lessons: "a" })).toMatchObject({
      state: "invalid",
      issues: [{ path: "lessons", code: "type" }],
    });
    expect(valid({ ...VALUE, checks: { ran: 1, why: 7 } })).toMatchObject({
      state: "invalid",
      issues: [{ path: "checks.why", code: "type" }],
    });
  });

  test("too long counts unless redaction could have made it so, within the cap", () => {
    const contract = reviewerContract({
      properties: {
        verdict: { values: ["ship"], role: "verdict" },
        note: { type: "string", max: 20, share: "cloud" },
        long: { type: "string", max: 600, share: "cloud", optional: true },
      },
    });
    const valid = (value: Record<string, unknown>) =>
      readCheckedReceipt(
        { contract: contract.contract, state: "valid", value, issues: [] },
        contract,
      ).state;
    // "Bearer xyz" became "Bearer [redacted]" and grew past max: fine.
    expect(valid({ verdict: "ship", note: "x".repeat(25) })).toBe("valid");
    // Nothing the hook does makes a string longer than the cap.
    expect(valid({ verdict: "ship", note: "x", long: "y".repeat(700) })).toBe(
      "invalid",
    );
  });

  test("an empty shared string costs nothing of the receipt's budget", () => {
    const { shape } = reviewerContract();
    const sent = cloudValue(
      shape,
      { ...VALUE, summary: "", lessons: ["", "still here"] },
      true,
    );
    expect(sent).toMatchObject({
      summary: "",
      lessons: ["", "still here"],
      checks: { why: "flaky" },
    });
  });
});

describe("an older control plane", () => {
  /** A server that refuses checked receipts, as origin/main's stepInput does. */
  function olderServer(accepts = false, acceptsKeys = true) {
    const seen: Record<string, unknown>[] = [];
    const send = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      if (new URL(url).pathname.endsWith("/steps")) seen.push(body);
      const receipt = body.receipt as Record<string, unknown> | undefined;
      const run = body.run as Record<string, unknown> | undefined;
      if (
        (!accepts && receipt && "checked" in receipt) ||
        (!acceptsKeys && run?.keys)
      )
        return Response.json(
          { error: { code: "INVALID_INPUT" } },
          { status: 422 },
        );
      return Response.json({ recorded: true });
    }) as unknown as typeof fetch;
    return { seen, send };
  }

  test("gets the step again without text, and from then on first", async () => {
    const at = sinkFor(true);
    at.finish(RECEIPT);
    const server = olderServer();
    await sendDecisionQueue(at.folder, at.file, at.env, server.send);
    expect(server.seen.map((body) => body.receipt)).toEqual([
      { checked: expect.objectContaining({ state: "valid" }) },
      { verdict: "ship", findings: [], usage: {} },
    ]);
    expect(JSON.stringify(server.seen[1])).not.toMatch(/fixed it|Acme/);
    expect(readStatus(at.folder)).toMatchObject({ rejected: 0 });
    at.finish(RECEIPT);
    await sendDecisionQueue(at.folder, at.file, at.env, server.send);
    expect(server.seen.slice(2).map((body) => body.receipt)).toEqual([
      { verdict: "ship", findings: [], usage: {} },
    ]);
  });

  test("a refusal that the fallback doesn't get past isn't remembered", async () => {
    const at = sinkFor(true);
    at.finish(RECEIPT);
    const refuseAll = (async () =>
      Response.json(
        { error: { code: "INVALID_INPUT" } },
        { status: 422 },
      )) as unknown as typeof fetch;
    await sendDecisionQueue(at.folder, at.file, at.env, refuseAll);
    expect(usesFallback(at.folder, "checked-receipt")).toBe(false);
  });

  test("learns both fallbacks from a server before keys and checked receipts", async () => {
    const at = sinkFor(true);
    const server = olderServer(false, false);
    at.finish(RECEIPT, "ENG-42");
    await sendDecisionQueue(at.folder, at.file, at.env, server.send);
    expect(server.seen.at(-1)).toMatchObject({
      run: { key: "run-1" },
      receipt: { verdict: "ship", findings: [], usage: {} },
    });
    expect(server.seen.at(-1)?.run).not.toHaveProperty("keys");
    expect(readStatus(at.folder)).toMatchObject({ rejected: 0 });

    const count = server.seen.length;
    at.finish(RECEIPT, "ENG-43");
    await sendDecisionQueue(at.folder, at.file, at.env, server.send);
    expect(server.seen.slice(count)).toEqual([server.seen[count - 1]]);
  });

  test("a current one gets the checked form only", async () => {
    const at = sinkFor(true);
    at.finish(RECEIPT);
    const server = olderServer(true);
    await sendDecisionQueue(at.folder, at.file, at.env, server.send);
    expect(server.seen).toHaveLength(1);
    expect(usesFallback(at.folder, "checked-receipt")).toBe(false);
  });

  test("a refusal is remembered for a day, then the new form is tried again", () => {
    const folder = mkdtempSync(join(tmpdir(), "nodrail-fallback-"));
    rememberFallback(folder, "checked-receipt", 0);
    expect(usesFallback(folder, "checked-receipt", 1000)).toBe(true);
    expect(usesFallback(folder, "checked-receipt", FALLBACK_TTL_MS + 1)).toBe(
      false,
    );
    expect(usesFallback(join(folder, "missing"), "checked-receipt")).toBe(
      false,
    );
  });
});
