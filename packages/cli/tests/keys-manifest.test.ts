// `keys:` in nodrail.yaml: compiled with the project's contracts, carried
// to the hook in the effective policy's contracts entry, and checked at
// lock time like every other declaration. `runs:` is gone.
import { describe, expect, test } from "vitest";
import { compilePolicies } from "@nodrail/sdk/yaml";
import {
  locked,
  project as setupProject,
  RESOURCES,
} from "./support/setup-project.ts";

const KEYS = `keys:
  issue:
    from: [env:NODRAIL_ISSUE, "branch:([A-Z][A-Z0-9]+-\\\\d+)"]
    share: cloud
`;

const withManifest = (extra: string) => ({
  ...RESOURCES,
  "nodrail.yaml": `${RESOURCES["nodrail.yaml"]}${extra}`,
});

describe("keys in nodrail.yaml", () => {
  test("apply carries them to the hook in the effective policy", async () => {
    const p = await locked(withManifest(KEYS));
    expect((await p.run("apply", "--yes")).code).toBe(0);
    const effective = p.read(".nodrail/effective.yaml");
    const compiled = compilePolicies([
      { name: "effective.yaml", text: effective },
    ]);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
    expect(compiled.document).toMatchObject({
      keys: {
        issue: {
          from: ["env:NODRAIL_ISSUE", "branch:([A-Z][A-Z0-9]+-\\d+)"],
          share: "cloud",
        },
      },
    });
    // No separate settings file, and no flag for one.
    expect(p.read(".claude/settings.json")).not.toContain("--runs");
  });

  test("a branch source without one capture group is refused at lock", async () => {
    const p = setupProject(
      withManifest(`keys:\n  issue:\n    from: ["branch:[A-Z]+-\\\\d+"]\n`),
    );
    const { code, err } = await p.run("policy", "lock");
    expect(code).not.toBe(0);
    expect(err).toContain("exactly 1 capture group");
  });

  test("a brief source no brief declares is refused at lock", async () => {
    const p = setupProject(
      withManifest(`keys:\n  ticket:\n    from: [brief:ticket]\n`),
    );
    const { code, err } = await p.run("policy", "lock");
    expect(code).not.toBe(0);
    expect(err).toContain("brief: ticket is declared by no agent's brief");
  });

  test("runs: is no longer a key of nodrail.yaml", async () => {
    const p = setupProject(
      withManifest(`runs:\n  issue_pattern: "gh-(\\\\d+)"\n`),
    );
    const { code, err } = await p.run("policy", "lock");
    expect(code).not.toBe(0);
    expect(err).toContain("runs: unknown key");
  });
});
