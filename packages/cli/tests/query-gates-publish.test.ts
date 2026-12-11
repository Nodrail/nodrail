// A gate on a saved query (engine level 10) is decided by each machine's
// hook from its own run ledger. A control plane that doesn't list
// gate.query is never given one to decide for the hosts it serves.
import { describe, expect, test } from "vitest";
import { queriesSource } from "../src/contracts/sources.ts";
import { unservedFeature } from "../src/setup/connect-features.ts";

const GATED = `- required_engine_version: 10
- contracts:
    keys:
      issue: { from: [env:NODRAIL_ISSUE] }
- queries:
    shipped: { agent: reviewer, where: { verdict: ship }, since: 7d }
- rule: Push
  command: { prefix: git push }
  effect: allow
- gate: Shipped
  command: { prefix: git push }
  requires:
    - { query: shipped, per: key.issue }
`;

const PLAIN = `- required_engine_version: 3
- rule: Push
  command: { prefix: git push }
  effect: allow
`;

describe("publishing a gate on a saved query", () => {
  test("is refused by a control plane without gate.query, naming it", async () => {
    const said = await unservedFeature(GATED, async () => ({
      features: ["run.keys"],
    }));
    expect(said).toContain("gate.query");
    expect(said).toContain("requires[].query");
  });

  test("goes ahead with one that lists it", async () => {
    expect(
      await unservedFeature(GATED, async () => ({
        features: ["gate.query"],
      })),
    ).toBeNull();
  });

  test("never asks the server about a policy that doesn't need it", async () => {
    let asked = false;
    expect(
      await unservedFeature(PLAIN, async () => {
        asked = true;
        return {};
      }),
    ).toBeNull();
    expect(asked).toBe(false);
  });
});

describe("the queries plan carries to the hook", () => {
  const manifest = `kind: nodrail.project/v1
queries:
  shipped: { agent: reviewer, where: { verdict: ship }, since: 7d }
  scorecard: { group_by: agent, since: 30d }
`;
  const gate = `- gate: Shipped
  command: { prefix: git push }
  requires: [{ query: shipped }]
`;

  test("are only those a gate names, at engine level 10", () => {
    const source = queriesSource(manifest, [{ text: gate }]);
    expect(source?.text).toContain("required_engine_version: 10");
    expect(source?.text).toContain("shipped:");
    expect(source?.text).not.toContain("scorecard");
  });

  test("are none when no gate names one, so the level stays", () => {
    expect(queriesSource(manifest, [{ text: PLAIN }])).toBeNull();
  });

  test("leave a query a rule file declares itself to it", () => {
    const own = `${gate}- queries:\n    shipped: { agent: qa }\n`;
    expect(queriesSource(manifest, [{ text: own }])).toBeNull();
  });
});
