// Every recipe in docs/recipes.md is a project that locks and plans: each
// `yaml contracts` block is written out as its files (nodrail.yaml, the
// resources in the folder it names, the rules file it imports), locked with
// `nodrail policy lock`, and planned on every runtime it declares.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { parse, stringify } from "yaml";
import { codeBlocks } from "../../sdk/tests/support/sugar.ts";
import { codexTools, locked, planFor } from "./support/setup-project.ts";

type Recipe = {
  "nodrail.yaml": {
    runtimes: string[];
    resources?: string;
    imports?: (string | { ref: string })[];
  };
  resources?: object[];
  policy?: object[];
};

const page = readFileSync(
  join(import.meta.dirname, "../docs/recipes.md"),
  "utf8",
);
/** Each recipe by the heading of its section. */
const recipes = page
  .split(/^## /m)
  .slice(1)
  .flatMap((section) =>
    codeBlocks(section)
      .filter(({ info }) => info === "yaml contracts")
      .map(
        ({ body }) => [section.split("\n")[0]!, parse(body) as Recipe] as const,
      ),
  );

/** The project's files, where its manifest says they are. */
function filesOf(recipe: Recipe) {
  const manifest = recipe["nodrail.yaml"];
  const files: Record<string, string> = {
    "nodrail.yaml": stringify(manifest),
  };
  if (recipe.resources)
    files[join(manifest.resources!, "agents.yaml")] = recipe.resources
      .map((resource) => stringify(resource))
      .join("---\n");
  if (recipe.policy) {
    const [file] = (manifest.imports ?? [])
      .map((ref) => (typeof ref === "string" ? ref : ref.ref))
      .filter((ref) => ref.startsWith("./"));
    files[file!] = stringify(recipe.policy);
  }
  return files;
}

test("the page has a recipe for each common need", () => {
  expect(recipes.length).toBeGreaterThanOrEqual(9);
});

test.each(recipes)(
  "%s: locks and plans on each runtime it declares",
  async (_, recipe) => {
    const p = await locked(filesOf(recipe), codexTools());
    for (const runtime of recipe["nodrail.yaml"].runtimes) {
      const plan = planFor(p, runtime);
      expect(plan.problems, runtime).toEqual([]);
      expect(
        plan.checks.filter((check) => !check.ok),
        runtime,
      ).toEqual([]);
    }
  },
);
