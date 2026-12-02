// The Cloud hook with the receipt contracts `nodrail apply` writes to
// `.nodrail/contracts.json`: a finished step's receipt is read here and
// sent checked, with text only where the contract shares it and the
// project opts in. Without the contract, or without its checker, the block
// goes as written, as before.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { CONTRACTS_FILE, hookReceipt } from "../../src/client/hook-contracts";
import { runHook } from "../../src/client/hooks";
import { compilePolicies } from "../../src/yaml";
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
};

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

  test("without a checker or a contract, nothing written goes", async () => {
    const where = { cwd: project("cloud"), env };
    const failing = () => Promise.reject(new Error("no chunk"));
    const unread = await hookReceipt(MESSAGE, "qa", where, failing);
    expect(unread).toEqual({
      receipt: { verdict: null, findings: [], usage: {} },
      note: expect.stringContaining("nodrail apply") as string,
    });
    // No contract for this agent: read as a fixed receipt.
    expect(await hookReceipt(MESSAGE, "dev", where)).toEqual({
      receipt: { verdict: "pass", findings: [], usage: {} },
      note: null,
    });
    // No contracts file at all: the same.
    const bare = { cwd: mkdtempSync(join(tmpdir(), "nodrail-bare-")), env };
    expect((await hookReceipt(MESSAGE, "qa", bare)).receipt).toEqual({
      verdict: "pass",
      findings: [],
      usage: {},
    });
    expect(await hookReceipt("no receipt", "dev", where)).toEqual({
      receipt: null,
      note: null,
    });
    expect(
      (await hookReceipt("no receipt", "qa", where)).receipt,
    ).toMatchObject({ checked: { state: "missing", value: null } });
  });

  test("a contract out of date: the person is told, the agent's hand-back isn't refused", async () => {
    const fake = fakeNodrail();
    const fetch = (async (input: string, init: RequestInit) => {
      if (String(input).endsWith("/steps")) {
        await fake.fetch(input, init);
        return Response.json({
          recorded: true,
          receipt: {
            state: "invalid",
            reason:
              "the hook's receipt contract is out of date: run nodrail apply",
            stale: true,
          },
        });
      }
      return fake.fetch(input, init);
    }) as typeof globalThis.fetch;
    const cwd = project("cloud");
    const result = await runHook(
      JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "SubagentHandback",
        tool_input: { message: MESSAGE },
        tool_use_id: "toolu_9",
        cwd,
        session_id: "s1",
        agent_id: "a1",
        agent_type: "qa",
      }),
      env,
      { fetch },
    );
    expect(result.stdout).not.toContain("can't be accepted");
    expect(result.stderr).toContain("out of date. Run nodrail apply");
    expect(result.stderr).toContain("nodrail apply");
    const stop = await runHook(
      JSON.stringify({
        hook_event_name: "SubagentStop",
        cwd,
        session_id: "s1",
        agent_id: "a1",
        agent_type: "qa",
        last_assistant_message: MESSAGE,
      }),
      env,
      { fetch },
    );
    expect(stop).toMatchObject({ exitCode: 0, stdout: "" });
    expect(stop.stderr).toContain("nodrail apply");
  });
});
