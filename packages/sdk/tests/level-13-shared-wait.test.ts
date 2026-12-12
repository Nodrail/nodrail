// `wait` on a run limit the control plane counts (engine level 13): not read
// yet, so it is refused at that level as at any other.
import { expect, test } from "vitest";
import { compilePolicies } from "../src/yaml.ts";

test.each(["environment", "project"])(
  "a limit across the %s that counts runs still can't hold a call",
  (across) => {
    const result = compilePolicies([
      {
        name: "rules.yaml",
        text: `- required_engine_version: 13
- run_limit: Heavy suites
  id: heavy
  max_active_runs: 2
  across: ${across}
  count: runs
  wait: 5
`,
      },
    ]);
    expect(result.ok ? "compiled" : result.issues[0]?.message).toContain(
      "wait is for a limit the hook counts on this machine",
    );
  },
);
