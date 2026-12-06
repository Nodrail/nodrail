// Shared fields in setup: `apply` gives the Cloud hook each agent's receipt
// contract, which says what is shared, and `plan` says, for a connected
// project, which gate conditions read a value Cloud never has.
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
      team: { values: ["a", "b"], optional: true, share: "local" },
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
      where: { summary: done, notes: ok, area: api, team: a }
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

function notes(connect: object | null, shapes: object = SHAPES, gate = GATE) {
  const items = parse(gate) as unknown[];
  const result = compileContracts({
    manifest: { shapes, receipts: { qa: { shape: "qa-result" } } },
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

describe("plan's note on gate conditions over receipt values", () => {
  test("a connected project is told of values the contract keeps local, and of exact matches on shared text", () => {
    const lines = notes({ decide: "cloud" });
    expect(lines[0]).toContain("never in Cloud");
    expect(lines.slice(1, 3)).toEqual([
      '  gate "QA before the pull request": where notes on receipt:qa, but the contract keeps it local',
      '  gate "QA before the pull request": where team on receipt:qa, but the contract keeps it local',
    ]);
    expect(lines[3]).toContain("redacted and cut at 500 characters");
    expect(lines.slice(4)).toEqual([
      '  gate "QA before the pull request": where summary on receipt:qa compares shared text exactly',
    ]);
    // A shared enum is read in Cloud as written.
    expect(lines.join("\n")).not.toContain("where area");
  });

  test("a project that isn't connected has nothing to be told", () => {
    expect(notes(null)).toEqual([]);
  });

  test("a gate on a receipt whose verdict the contract keeps local is never met in Cloud", () => {
    const local = {
      "qa-result": {
        properties: {
          ...SHAPES["qa-result"].properties,
          verdict: {
            values: ["pass", "fail"],
            role: "verdict",
            share: "local",
          },
        },
      },
    };
    const lines = notes({ decide: "cloud" }, local);
    expect(lines[0]).toContain("its verdict included");
    expect(lines[1]).toBe(
      '  gate "QA before the pull request": on receipt:qa, but the contract keeps its verdict local (verdict)',
    );
  });

  test("a gate with only where doesn't read the verdict, so a local verdict isn't named", () => {
    const local = {
      "qa-result": {
        properties: {
          ...SHAPES["qa-result"].properties,
          verdict: {
            values: ["pass", "fail"],
            role: "verdict",
            share: "local",
          },
        },
      },
    };
    const lines = notes(
      { decide: "cloud" },
      local,
      GATE.replace("      verdict: pass\n", "").replace(
        "required_engine_version: 4",
        "required_engine_version: 7",
      ),
    );
    expect(lines.join("\n")).not.toContain("keeps its verdict local");
    expect(lines).toContain(
      '  gate "QA before the pull request": where notes on receipt:qa, but the contract keeps it local',
    );
  });

  test("a reported value that isn't text and is kept local is named", () => {
    const reported = {
      "qa-result": {
        properties: {
          ...SHAPES["qa-result"].properties,
          team: {
            values: ["a", "b"],
            optional: true,
            share: "local",
            report: true,
          },
          notes: { type: "string", optional: true, report: true },
        },
      },
    };
    const lines = notes({ decide: "cloud" }, reported);
    const at = lines.findIndex((line) => line.includes("report: true"));
    expect(lines[at]).toContain("share: local");
    // Text is local unless declared otherwise: not named.
    expect(lines.slice(at + 1)).toEqual(["  receipt:qa: team"]);
  });
});

describe(".nodrail/contracts.json for the Cloud hook", () => {
  test("carries each agent's receipt contract, which says what is shared", () => {
    const file = accountableFiles({
      root: mkdtempSync(join(tmpdir(), "nodrail-receipts-apply-")),
      effective: RULES,
      setup: { connect: { decide: "cloud" } },
    }).find((each) => each.path === CONTRACTS_FILE);
    const written = JSON.parse(file!.content.toString("utf8")) as {
      receipts: Record<string, { shape: { properties: object } }>;
    };
    expect(Object.keys(written)).toEqual(["version", "receipts"]);
    expect(written.receipts.qa!.shape.properties).toMatchObject({
      summary: { share: "cloud" },
    });
  });
});
