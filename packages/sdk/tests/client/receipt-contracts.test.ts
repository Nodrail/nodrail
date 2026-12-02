// The Cloud hook reads every receipt itself, never sending it as written:
// with the receipt contract `nodrail apply` writes to
// `.nodrail/contracts.json`, else the one Cloud gives it (kept as a copy),
// it sends the receipt checked, with text only where the contract shares it
// and the project opts in; with none, a fixed receipt's verdict, findings
// and usage. When Cloud says its contract is out of date, it asks for the
// current one and sends the receipt again.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { CONTRACTS_FILE, hookReceipt } from "../../src/client/hook-contracts";
import { readFixedReceipt } from "../../src/client/fixed-receipt";
import { runHook } from "../../src/client/hooks";
import { parseReceipt } from "../../src/receipts";
import { compilePolicies } from "../../src/yaml";
import { contractDigest } from "../../src/shapes/index";
import { fakeNodrail } from "./support/fake-nodrail";

const RULES = `- required_engine_version: 4
- contracts:
    shapes:
      qa-result:
        properties:
          verdict: { values: [pass, fail], role: verdict }
          summary: { type: string, share: cloud }
          notes: { type: string, optional: true }
    receipts:
      qa: { shape: qa-result }
- rule: Start agents
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow
`;

function project(receiptText?: "cloud") {
  const compiled = compilePolicies([{ name: "rules.yaml", text: RULES }]);
  if (!compiled.ok || !("receipts" in compiled.document))
    throw new Error("expected contracts");
  const root = mkdtempSync(join(tmpdir(), "nodrail-hook-receipts-"));
  mkdirSync(join(root, ".nodrail"));
  writeFileSync(
    join(root, CONTRACTS_FILE),
    JSON.stringify({
      version: 1,
      receipts: compiled.document.receipts,
      ...(receiptText ? { receipt_text: receiptText } : {}),
    }),
  );
  return root;
}

const env = {
  NODRAIL_URL: "https://x",
  NODRAIL_CREDENTIAL: "c",
  NODRAIL_LEDGER: mkdtempSync(join(tmpdir(), "nodrail-hook-ledger-")),
  // Outside git, Nodrail's own folder is ~/.nodrail: a home of its own.
  HOME: mkdtempSync(join(tmpdir(), "nodrail-hook-home-")),
};

/** The qa contract as Cloud has it. */
function qaContract() {
  const compiled = compilePolicies([{ name: "rules.yaml", text: RULES }]);
  if (!compiled.ok || !("receipts" in compiled.document))
    throw new Error("expected contracts");
  return compiled.document.receipts.qa!;
}

/** A Cloud whose /steps answers in turn, and whose receipt contract for qa is `contract`. */
function cloud(answers: unknown[], contract: unknown = qaContract()) {
  const fake = fakeNodrail(undefined, { qa: contract });
  const fetch = (async (input: string, init: RequestInit) => {
    const response = await fake.fetch(input, init);
    if (!String(input).endsWith("/steps")) return response;
    return Response.json(answers.shift() ?? { recorded: true });
  }) as typeof globalThis.fetch;
  return { ...fake, fetch };
}

const stopEvent = (cwd: string) =>
  JSON.stringify({
    hook_event_name: "SubagentStop",
    cwd,
    session_id: "s1",
    agent_id: "a1",
    agent_type: "qa",
    last_assistant_message: MESSAGE,
  });

const bareFolder = () => mkdtempSync(join(tmpdir(), "nodrail-bare-"));
const homeOf = () => ({
  ...env,
  HOME: mkdtempSync(join(tmpdir(), "nodrail-home-")),
});

const MESSAGE =
  "Checked.\n\n```nodrail-receipt\nverdict: pass\nsummary: all green, token=abc123secret\nnotes: Acme's data\n```";

async function stop(cwd: string) {
  const server = fakeNodrail();
  await runHook(
    JSON.stringify({
      hook_event_name: "SubagentStop",
      cwd,
      session_id: "s1",
      agent_id: "a1",
      agent_type: "qa",
      last_assistant_message: MESSAGE,
    }),
    env,
    { fetch: server.fetch },
  );
  return server.requests.find((request) => request.path === "/steps")?.body;
}

describe("receipts on the Cloud hook with their contracts", () => {
  test("a project that shares sends only shared text, redacted", async () => {
    const body = await stop(project("cloud"));
    expect(body?.receipt).toEqual({
      checked: {
        contract: expect.stringMatching(/^sha256:/),
        state: "valid",
        value: { verdict: "pass", summary: "all green, token=[redacted]" },
        issues: [],
      },
    });
    expect(JSON.stringify(body)).not.toMatch(/Acme|abc123secret/);
  });

  test("a project that keeps text local sends none", async () => {
    const body = await stop(project());
    expect(body?.receipt).toMatchObject({
      checked: { state: "valid", value: { verdict: "pass" } },
    });
    expect(JSON.stringify(body)).not.toMatch(/all green|Acme/);
  });

  test("without a checker, a declared receipt goes with nothing read, and a fixed one is still read", async () => {
    const where = { cwd: project("cloud"), env };
    const load = () => Promise.reject(new Error("no chunk"));
    expect(await hookReceipt(MESSAGE, "qa", where, { load })).toEqual({
      receipt: { verdict: null, findings: [], usage: {} },
      note: expect.stringContaining("can't read qa's receipt") as string,
    });
    // A fixed receipt keeps its verdict: a broken chunk closes no gate.
    expect(await hookReceipt(MESSAGE, "dev", where, { load })).toEqual({
      receipt: { verdict: "pass", findings: [], usage: {} },
      note: null,
    });
    expect(await hookReceipt("no receipt", "dev", where)).toEqual({
      receipt: null,
      note: null,
    });
    expect(
      (await hookReceipt("no receipt", "qa", where)).receipt,
    ).toMatchObject({ checked: { state: "missing", value: null } });
  });

  test("without nodrail apply, the contract comes from Cloud, is kept, and the receipt goes checked", async () => {
    const at = homeOf();
    const server = cloud([]);
    const cwd = bareFolder();
    await runHook(stopEvent(cwd), at, { fetch: server.fetch });
    expect(server.sent()[0]?.body).toMatchObject({
      receipt: {
        checked: { contract: qaContract().contract, state: "valid" },
      },
    });
    // No project opt-in without the contracts file: no text.
    expect(JSON.stringify(server.sent())).not.toMatch(/all green|Acme/);
    const asked = () =>
      server.requests.filter(({ path }) => path.startsWith("/receipt-contract"))
        .length;
    expect(asked()).toBe(1);
    await runHook(stopEvent(cwd), at, { fetch: server.fetch });
    expect(asked()).toBe(1);
  });

  test("a changed copy can't make a receipt count: Cloud's digest decides", async () => {
    const at = homeOf();
    const cwd = bareFolder();
    await runHook(stopEvent(cwd), at, { fetch: cloud([]).fetch });
    const copy = join(at.HOME, ".nodrail", "receipt-contracts", "qa.json");
    const widened = (digest: (shape: unknown) => string | null) => {
      const changed = JSON.parse(readFileSync(copy, "utf8")) as {
        contract: string;
        shape: { properties: { verdict: { values: string[] } } };
      };
      changed.shape.properties.verdict.values.push("yolo");
      changed.contract = digest(changed.shape) ?? changed.contract;
      writeFileSync(copy, JSON.stringify(changed));
    };
    const yolo = stopEvent(cwd).replace("verdict: pass", "verdict: yolo");
    // Widened, its digest no longer its shape's: no copy, Cloud is asked.
    widened(() => null);
    let server = cloud([]);
    await runHook(yolo, at, { fetch: server.fetch });
    expect(server.sent()[0]?.body).toMatchObject({
      receipt: {
        checked: { contract: qaContract().contract, state: "invalid" },
      },
    });
    // Widened with a digest to match: a contract Cloud doesn't pin. Cloud
    // says so, and the hook reads it again with Cloud's.
    widened((shape) => contractDigest("shape", shape as never));
    const stale = {
      recorded: true,
      receipt: { state: "invalid", stale: true },
    };
    server = cloud([stale]);
    await runHook(yolo, at, { fetch: server.fetch });
    const [forged, again] = server.sent().map(({ body }) => body);
    expect(forged).toMatchObject({
      receipt: { checked: { state: "valid", value: { verdict: "yolo" } } },
    });
    expect(again).toMatchObject({
      receipt: {
        checked: { contract: qaContract().contract, state: "invalid" },
      },
    });
  });

  test("out of date: the hook asks for Cloud's contract and sends again, so the hand-back counts", async () => {
    const at = homeOf();
    const stale = {
      recorded: true,
      receipt: {
        state: "invalid",
        reason: "the hook's receipt contract is out of date: run nodrail apply",
        stale: true,
      },
    };
    const server = cloud([
      stale,
      { recorded: true, receipt: { state: "valid", reason: null } },
    ]);
    const result = await runHook(
      JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "SubagentHandback",
        tool_input: { message: MESSAGE },
        tool_use_id: "toolu_9",
        cwd: project("cloud"),
        session_id: "s1",
        agent_id: "a1",
        agent_type: "qa",
      }),
      at,
      { fetch: server.fetch },
    );
    expect(result.stdout).not.toContain("can't be accepted");
    expect(result.stdout).not.toContain("systemMessage");
    expect(server.sent().filter(({ path }) => path === "/steps")).toHaveLength(
      2,
    );
  });

  test("Cloud out of reach: nothing written goes, and the person is told on screen", async () => {
    const at = homeOf();
    const fake = fakeNodrail();
    const fetch = (async (input: string, init: RequestInit) =>
      String(input).includes("/receipt-contract")
        ? new Response("{}", { status: 503 })
        : fake.fetch(input, init)) as typeof globalThis.fetch;
    const result = await runHook(stopEvent(bareFolder()), at, { fetch });
    expect(fake.sent()[0]?.body).toMatchObject({
      receipt: { verdict: "pass", findings: [], usage: {} },
    });
    expect(JSON.parse(result.stdout)).toEqual({
      systemMessage:
        "Nodrail: can't get qa's receipt contract. Run nodrail apply.",
    });
    expect(result.stderr).toBe("");
  });

  test("the hook's own fixed reader reads what agents write as the parser does", () => {
    for (const body of [
      "verdict: pass\nfindings: [Flaky Test, types]\ntokens: 12\nusd: 0.5",
      "verdict: 'FAIL'\nfindings:\n  - tests\n  - lint\nreason: why",
      "verdict: not a verdict word at all and far too long to count\nfindings: []",
      "findings: [ok]",
    ]) {
      const message = `Done.\n\n\`\`\`nodrail-receipt\n${body}\n\`\`\``;
      expect(readFixedReceipt(message)).toEqual({
        ...parseReceipt(message),
        reason: undefined,
      } as object);
    }
    expect(readFixedReceipt("no receipt")).toEqual({
      verdict: null,
      findings: [],
      usage: {},
    });
  });
});
