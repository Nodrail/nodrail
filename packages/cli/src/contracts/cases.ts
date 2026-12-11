// Contract test cases (C06) run against a project's contracts, for
// `nodrail contracts test`: the same compile as the lock's, with cases.
import type { ProjectResolution } from "@nodrail/sdk/yaml";
import { compileContracts } from "./engine.ts";
import { agentDocuments, policyItems, type Declared } from "./sources.ts";

/**
 * Each case's result, its failure if any, and what kept cases from
 * running: a contract that doesn't compile, a case that isn't one.
 */
export function projectCases(
  resolution: ProjectResolution,
  declared: Declared,
  cases: unknown[],
) {
  const { items } = policyItems(resolution);
  const agents = agentDocuments(resolution.setup, declared);
  const result = compileContracts({
    manifest: declared.manifest ?? {},
    resources: agents.map((each) => each.document),
    policy: items,
    cases,
  });
  const failures = new Map<number, string>();
  const problems: string[] = [];
  for (const issue of result.issues) {
    const [first, index] = issue.path;
    if (issue.code === "case-failed" && first === "cases")
      failures.set(Number(index), issue.message);
    else
      problems.push(
        `${issue.path.join(".")}: ${issue.message} (${issue.code})`,
      );
  }
  return { cases: result.cases, failures, problems };
}
