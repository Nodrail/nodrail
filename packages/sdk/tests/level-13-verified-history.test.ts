// `externally-verified` evidence by key, age or count (engine level 13): not
// read yet, so it is refused at that level as at any other.
import { expect, test } from "vitest";
import { compilePolicies } from "../src/yaml.ts";

const compile = (about: string, requires: string) => {
  const result = compilePolicies([
    {
      name: "rules.yaml",
      text: `- required_engine_version: 13
- contracts:
    keys:
      issue: { from: [env:NODRAIL_ISSUE], share: cloud }
    shapes:
      approval: { properties: { status: { values: [approved, refused] } } }
    evidence:
      approval:
        shape: approval
        subject: ${about}
        producers: [{ class: externally-verified, verifier: ci }]
- gate: Approved
  command: { prefix: git push }
  requires:
    - evidence: approval
      authority: externally-verified
      where: { status: approved }
${requires}`,
    },
  ]);
  return result.ok ? [] : result.issues.map(({ message }) => message);
};

test("is refused, and the latest about a revision is not", () => {
  const revision = "      subject: revision\n";
  expect(compile("revision", revision)).toEqual([]);
  for (const [about, requires] of [
    ["key.issue", "      subject: key.issue\n"],
    ["revision", `${revision}      max_age: 1h\n`],
    ["revision", `${revision}      count: 2\n`],
  ] as const)
    expect(compile(about, requires).join(), requires).toContain(
      "Evidence read by key, age or count is read from this machine's events",
    );
});
