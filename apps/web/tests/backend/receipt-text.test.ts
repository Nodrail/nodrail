// Receipt text is local first. Cloud keeps a step's verdict, findings,
// usage and state, and of its free text only what the contract marks
// `share: cloud` and the hook's project shared, redacted and capped, however
// the receipt arrives: as the block written (Cloud reads it and keeps no
// text) or as the hook's checked reading (Cloud checks it again and drops
// whatever text it shouldn't have). GET /runs/receipts lists what is kept.
import { NextRequest } from "next/server";
import { describe, expect, test } from "vitest";
import { compilePolicies } from "@nodrail/sdk/yaml";
import { GET as receiptsRoute } from "@/app/api/v1/runs/receipts/route";
import { dispatch, ENV, publish, step } from "./runs-world";
import {
  admin,
  readerToken,
  useDatabase,
  workspaceWithToken,
  type TestWorkspace,
} from "./world";

useDatabase();

const RULES = `- required_engine_version: 4

- contracts:
    shapes:
      reviewer-result:
        properties:
          verdict: { values: [ship, fix-first], role: verdict }
          summary: { type: string, share: cloud, report: true }
          private: { type: string, optional: true, report: true }
          area: { values: [api, ui], optional: true, report: true }
    receipts:
      reviewer: { shape: reviewer-result }

- rule: Start subagents
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow

- gate: Reviewed before the pull request
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: exact, value: github }
  requires:
    - agent: reviewer
      verdict: [ship]
`;

async function rig() {
  const { w, token } = await workspaceWithToken();
  await publish(w, RULES);
  // The receipt contract's digest, as the hook that compiled the rules has it.
  const compiled = compilePolicies([{ name: "rules.yaml", text: RULES }]);
  if (!compiled.ok || !("receipts" in compiled.document))
    throw new Error("the test's rules don't compile");
  return { w, token, contract: compiled.document.receipts.reviewer!.contract };
}

let steps = 0;

async function finished(
  token: string,
  key: string,
  receipt: object | undefined,
  agent = "reviewer",
) {
  steps += 1;
  const id = `${agent}-${steps}`;
  await step(token, { run: { key }, step: { id, agent }, event: "started" });
  return step(token, {
    run: { key },
    step: { id, agent },
    event: "finished",
    ...(receipt ? { receipt } : {}),
  });
}

/** Everything Cloud holds about the workspace's receipts, as text. */
async function kept(w: TestWorkspace) {
  const rows = await admin.query(
    `SELECT receipt::text AS receipt FROM nodrail.run_steps WHERE workspace_id = $1
     UNION ALL
     SELECT payload::text FROM nodrail.contract_events WHERE workspace_id = $1`,
    [w.id],
  );
  return JSON.stringify(rows);
}

const block = (body: string) =>
  `Done.\n\n\`\`\`nodrail-receipt\n${body}\n\`\`\``;

const LONG = `Fixed it. Bearer abcdefghijklmnopqrstuvwx ${"x".repeat(900)}`;

describe("a block as written", () => {
  test("Cloud judges it, and keeps none of its free text", async () => {
    const { w, token } = await rig();
    const answer = await finished(token, "feat/text", {
      text: block(
        "verdict: ship\nsummary: the shared summary\nprivate: Acme's outage\narea: api",
      ),
    });
    expect(answer).toMatchObject({ receipt: { state: "valid" } });
    expect((await dispatch(token, "github", { key: "feat/text" })).code).toBe(
      "READY",
    );
    const text = await kept(w);
    expect(text).not.toContain("Acme");
    // Shared text is the hook's to send: a raw block says nothing of the project's choice.
    expect(text).not.toContain("shared summary");
    expect(text).toContain("api");
  });
});

describe("a checked receipt", () => {
  test("keeps only shared text, capped and redacted, even when the hook sends more", async () => {
    const { w, token, contract } = await rig();
    const answer = await finished(token, "feat/checked", {
      checked: {
        contract,
        state: "valid",
        value: {
          verdict: "ship",
          summary: LONG,
          private: "Acme's outage",
          area: "api",
        },
        issues: [],
      },
    });
    expect(answer).toMatchObject({ receipt: { state: "valid" } });
    expect(
      (await dispatch(token, "github", { key: "feat/checked" })).code,
    ).toBe("READY");
    const [row] = (await admin.query(
      `SELECT verdict, receipt FROM nodrail.run_steps WHERE workspace_id = $1`,
      [w.id],
    )) as { verdict: string; receipt: { contract: { value: object } } }[];
    expect(row?.verdict).toBe("ship");
    const value = row!.receipt.contract.value as Record<string, string>;
    expect(Object.keys(value).sort()).toEqual(["area", "summary", "verdict"]);
    expect(Array.from(value.summary!)).toHaveLength(500);
    expect(value.summary).toContain("Bearer [redacted]");
    const text = await kept(w);
    expect(text).not.toContain("Acme");
    expect(text).not.toContain("abcdefghijklmnop");
  });

  test("is valid with its required text kept home, and checked again for the rest", async () => {
    const { token, contract } = await rig();
    const sent = (value: object) =>
      finished(token, "feat/home", {
        checked: { contract, state: "valid", value, issues: [] },
      });
    expect(await sent({ verdict: "ship" })).toMatchObject({
      receipt: { state: "valid" },
    });
    expect(await sent({ verdict: "yolo" })).toMatchObject({
      receipt: { state: "invalid" },
    });
    expect(
      await finished(token, "feat/other", {
        checked: {
          contract: `sha256:${"0".repeat(64)}`,
          state: "valid",
          value: { verdict: "ship" },
          issues: [],
        },
      }),
    ).toMatchObject({ receipt: { state: "invalid" } });
    await expect(
      finished(token, "feat/bad", {
        checked: {
          contract,
          state: "invalid",
          value: null,
          issues: [{ path: "the agent's words", code: "unknown" }],
        },
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});

describe("a fixed receipt", () => {
  test("keeps its verdict and never its reason or lesson", async () => {
    const { w, token } = await rig();
    await finished(
      token,
      "feat/fixed",
      {
        text: block(
          "verdict: pass\nreason: Acme's outage\nlesson: never trust Acme",
        ),
      },
      "qa",
    );
    const text = await kept(w);
    expect(text).not.toContain("Acme");
  });
});

describe("GET /runs/receipts", () => {
  async function list(reader: string, query: string) {
    const response = await receiptsRoute(
      new NextRequest(
        `https://control.example.test/api/v1/runs/receipts?environment=${ENV}${query}`,
        { headers: { authorization: `Bearer ${reader}` } },
      ),
      { params: Promise.resolve({}) },
    );
    return {
      status: response.status,
      json: (await response.json()) as { items: Record<string, unknown>[] },
    };
  }

  test("lists what Cloud kept, newest first, by agent, verdict, time and count", async () => {
    const { w, token, contract } = await rig();
    await finished(token, "feat/a", {
      checked: {
        contract,
        state: "valid",
        value: { verdict: "ship", summary: "looks right", area: "ui" },
        issues: [],
      },
    });
    await finished(token, "feat/a", { text: block("verdict: fail") }, "qa");
    await finished(token, "feat/b", undefined, "qa");
    const reader = await readerToken(w);
    const all = await list(reader, "");
    expect(all.status).toBe(200);
    expect(all.json.items.map((item) => item.agent)).toEqual([
      "qa",
      "qa",
      "reviewer",
    ]);
    expect(all.json.items[2]).toMatchObject({
      run: "feat/a",
      verdict: "ship",
      state: "valid",
      contract: "reviewer",
      findings: null,
      value: { verdict: "ship", summary: "looks right", area: "ui" },
    });
    expect(all.json.items[1]).toMatchObject({
      verdict: "fail",
      state: null,
      value: null,
      findings: [],
    });
    const agents = async (query: string) =>
      (await list(reader, query)).json.items.map(
        (item) => `${String(item.agent)} ${String(item.verdict)}`,
      );
    expect(await agents("&agent=reviewer")).toEqual(["reviewer ship"]);
    expect(await agents("&verdict=none")).toEqual(["qa null"]);
    expect(await agents("&verdict=fail&since=1h")).toEqual(["qa fail"]);
    expect(await agents("&limit=1")).toHaveLength(1);
    await admin.query(
      `UPDATE nodrail.run_steps SET finished_at = finished_at - interval '2 days'
       WHERE workspace_id = $1 AND agent = 'reviewer'`,
      [w.id],
    );
    expect(await agents("&since=1d")).toEqual(["qa null", "qa fail"]);
    expect((await list(reader, "&since=2y")).status).toBe(422);
    expect((await list(reader, "&since=400d")).status).toBe(422);
  });

  test("a value kept before unshared text was dropped is never shown", async () => {
    const { w, token, contract } = await rig();
    await finished(token, "feat/old", {
      checked: {
        contract,
        state: "valid",
        value: { verdict: "ship", summary: "now" },
        issues: [],
      },
    });
    // A row as Cloud kept it before: unclassified text, no marker.
    await admin.query(
      `UPDATE nodrail.run_steps
       SET receipt = jsonb_set(receipt - 'text', '{contract,value}',
                               '{"verdict":"ship","private":"Acme"}')
       WHERE workspace_id = $1`,
      [w.id],
    );
    const { json } = await list(await readerToken(w), "");
    expect(json.items[0]).toMatchObject({ verdict: "ship", value: null });
    expect(JSON.stringify(json)).not.toContain("Acme");
  });
});
