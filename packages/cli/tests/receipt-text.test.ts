// Receipt text in setup: `apply` gives the Cloud hook each agent's receipt
// contract and the project's choice to share text, and `plan` says, for a
// connected project, which gate conditions read text Cloud never has.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { describe, expect, test } from "vitest";
import { compileContracts } from "@nodrail/sdk/contracts";
import { unsharedNotes } from "../src/contracts/paths.ts";
import { accountableFiles, CONTRACTS_FILE } from "../src/setup/accountable.ts";

const SHAPES = {
  "qa-result": {
    properties: {
      verdict: { values: ["pass", "fail"], role: "verdict" },
      summary: { type: "string", share: "cloud" },
      notes: { type: "string", optional: true },
      area: { values: ["api", "ui"], optional: true },
    },
  },
};

const GATE = `- required_engine_version: 4
- gate: QA before the pull request
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: exact, value: github }
  requires:
    - agent: qa
      verdict: pass
      where: { summary: done, notes: ok, area: api }
`;

const RULES = `- required_engine_version: 4
- contracts:
    shapes:
      qa-result:
        properties:
          verdict: { values: [pass, fail], role: verdict }
          summary: { type: string, share: cloud }
    receipts:
      qa: { shape: qa-result }
- rule: Start agents
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow
`;

function notes(connect: { receipt_text?: string } | null) {
  const items = parse(GATE) as unknown[];
  const result = compileContracts({
    manifest: { shapes: SHAPES, receipts: { qa: { shape: "qa-result" } } },
    resources: [
      {
        apiVersion: "nodrail.com/v1alpha1",
        kind: "Agent",
        metadata: { name: "qa" },
        spec: { receipt: "qa" },
      },
    ],
    policy: items,
  });
  expect(result.issues).toEqual([]);
  return unsharedNotes(result.contracts, items, connect);
}

describe("plan's note on gate conditions over receipt text", () => {
  test("a connected project that shares is told of unshared text, and of exact matches on shared text", () => {
    const lines = notes({ receipt_text: "cloud" });
    expect(lines[0]).toContain("never in Cloud");
    expect(lines[1]).toBe(
      '  gate "QA before the pull request": where notes on receipt:qa, but it isn\'t share: cloud',
    );
    expect(lines[2]).toContain("redacted and cut at 500 characters");
    expect(lines.slice(3)).toEqual([
      '  gate "QA before the pull request": where summary on receipt:qa compares shared text exactly',
    ]);
  });

  test("one that keeps text local is told of shared text too; enums are fine", () => {
    const lines = notes({}).join("\n");
    expect(lines).toContain(
      "where summary on receipt:qa, but the project keeps receipt text local (connect.receipt_text)",
    );
    expect(lines).toContain("where notes on receipt:qa");
    expect(lines).not.toContain("where area");
  });

  test("a project that isn't connected has nothing to be told", () => {
    expect(notes(null)).toEqual([]);
  });
});

describe(".nodrail/contracts.json for the Cloud hook", () => {
  const written = (connect: { decide: string; receipt_text?: string }) => {
    const file = accountableFiles({
      root: mkdtempSync(join(tmpdir(), "nodrail-receipts-apply-")),
      effective: RULES,
      setup: { connect },
    }).find((each) => each.path === CONTRACTS_FILE);
    return JSON.parse(file!.content.toString("utf8")) as Record<
      string,
      unknown
    >;
  };

  test("carries each agent's receipt contract, and the project's choice to share", () => {
    const local = written({ decide: "cloud" });
    expect(Object.keys(local.receipts as object)).toEqual(["qa"]);
    expect(local).not.toHaveProperty("receipt_text");
    expect(written({ decide: "cloud", receipt_text: "cloud" })).toMatchObject({
      version: 1,
      receipt_text: "cloud",
    });
  });
});
