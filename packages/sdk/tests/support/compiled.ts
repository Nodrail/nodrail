import type { PolicyDocument } from "../../src/policies";
import { compilePolicies } from "../../src/yaml";

/** One rules file's compiled document; a file that doesn't compile fails the test. */
export function compiled(text: string): PolicyDocument {
  const result = compilePolicies([{ name: "rules.yaml", text }]);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.document;
}

/** What compiling one rules file says is wrong with it; none when it compiles. */
export function compileProblems(text: string, name = "rules.yaml") {
  const result = compilePolicies([{ name, text }]);
  return result.ok ? [] : result.issues.map((issue) => issue.message);
}
