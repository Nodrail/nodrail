// Every recipe in docs/recipes.md is a project that locks and plans: each
// `yaml contracts` block is written out as its files (nodrail.yaml, the
// resources in the folder it names, the rules file it imports), locked with
// `nodrail policy lock`, and planned on every runtime it declares. Each
// saved query it declares is run over a ledger of the steps its own shapes
// allow, and must match some, so a query can't name a path no step has.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { parse, stringify } from "yaml";
import { stepQuery } from "@nodrail/sdk";
import { queryRuns } from "@nodrail/sdk/ledger";
import { codexTools, locked, planFor } from "./support/setup-project.ts";

type Property = {
  values?: unknown[];
  type?: string;
  min?: number;
  role?: string;
  properties?: Record<string, Property>;
};
type Recipe = {
  "nodrail.yaml": {
    runtimes: string[];
    resources?: string;
    imports?: (string | { ref: string })[];
    shapes?: Record<string, { properties: Record<string, Property> }>;
    receipts?: Record<string, { shape: string }>;
    keys?: Record<string, unknown>;
    queries?: Record<string, Record<string, unknown>>;
  };
  resources?: {
    kind: string;
    metadata: { name: string };
    spec?: { receipt?: string };
  }[];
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
    [...section.matchAll(/^```yaml contracts\n([\s\S]*?)^```$/gm)].map(
      ([, body]) => [section.split("\n")[0]!, parse(body!) as Recipe] as const,
    ),
  );

/** The project's files, where its manifest says they are. */
function filesOf(heading: string, recipe: Recipe) {
  const manifest = recipe["nodrail.yaml"];
  const files: Record<string, string> = {
    "nodrail.yaml": stringify(manifest),
  };
  if (recipe.resources) {
    if (!manifest.resources)
      throw new Error(`${heading}: resources, but no resources: folder`);
    files[join(manifest.resources, "agents.yaml")] = recipe.resources
      .map((resource) => stringify(resource))
      .join("---\n");
  }
  if (recipe.policy) {
    const [file] = (manifest.imports ?? [])
      .map((ref) => (typeof ref === "string" ? ref : ref.ref))
      .filter((ref) => ref.startsWith("./"));
    if (!file)
      throw new Error(
        `${heading}: a policy, but nodrail.yaml imports no ./ rules file to hold it`,
      );
    files[file] = stringify(recipe.policy);
  }
  return files;
}

/** Each value a property allows, its first one in every other property. */
function valuesOf(properties: Record<string, Property>) {
  const first = (property: Property): unknown =>
    property.properties
      ? Object.fromEntries(
          Object.entries(property.properties).map(([name, each]) => [
            name,
            first(each),
          ]),
        )
      : (property.values?.[0] ??
        (property.type === "integer" || property.type === "number"
          ? (property.min ?? 0)
          : property.type === "boolean"
            ? true
            : "sample"));
  const base = first({ properties }) as Record<string, unknown>;
  return [
    base,
    ...Object.entries(properties).flatMap(([name, property]) =>
      (property.values ?? []).map((value) => ({ ...base, [name]: value })),
    ),
  ];
}

/** A run ledger of the steps the recipe's agents and receipts allow. */
function ledgerOf(recipe: Recipe) {
  const manifest = recipe["nodrail.yaml"];
  const at = new Date().toISOString();
  const keys = Object.keys(manifest.keys ?? {}).map((name) => ({
    type: "run.key",
    at,
    name,
    value: "SAMPLE-1",
    source: "env:SAMPLE",
  }));
  const step = (agent: string, extra: object) => ({
    type: "step.finished",
    step: `s${agent}`,
    agent,
    at,
    verdict: null,
    findings: [],
    usage: { tokens: 10, usd: 0.5 },
    ...extra,
  });
  const events = (recipe.resources ?? [])
    .filter((resource) => resource.kind === "Agent")
    .flatMap(({ metadata: { name }, spec = {} }) => {
      const receipt = spec.receipt && manifest.receipts?.[spec.receipt];
      if (!receipt) return [step(name, {})];
      const { properties } = manifest.shapes![receipt.shape]!;
      const said = Object.keys(properties).find(
        (each) => properties[each]!.role === "verdict",
      );
      return valuesOf(properties).map((value) =>
        step(name, {
          verdict: said ? value[said] : null,
          receipt: {
            name: spec.receipt,
            contract: `sha256:${"0".repeat(64)}`,
            state: "valid",
            via: "stop",
            value,
            findings: 0,
            issues: [],
            reason: null,
          },
        }),
      );
    });
  return [{ run: "r", events: [...keys, ...events] }] as never;
}

test("the page has a recipe for each common need", () => {
  expect(recipes.length).toBeGreaterThanOrEqual(9);
});

test.each(recipes)(
  "%s: locks and plans on each runtime it declares",
  async (heading, recipe) => {
    const p = await locked(filesOf(heading, recipe), codexTools());
    for (const runtime of recipe["nodrail.yaml"].runtimes) {
      // Codex can't be set up on Windows yet; plan says so (codex.ts).
      if (runtime === "codex" && process.platform === "win32") continue;
      const plan = planFor(p, runtime);
      expect(plan.problems, runtime).toEqual([]);
      expect(
        plan.checks.filter((check) => !check.ok),
        runtime,
      ).toEqual([]);
    }
  },
);

test.each(recipes.filter(([, recipe]) => recipe["nodrail.yaml"].queries))(
  "%s: each saved query matches steps the recipe's shapes allow",
  (_, recipe) => {
    const runs = ledgerOf(recipe);
    for (const [name, saved] of Object.entries(
      recipe["nodrail.yaml"].queries!,
    )) {
      const query = stepQuery.parse(saved);
      const { rows } = queryRuns(runs, query);
      const matched = rows.filter(
        (row) => !query.group_by || row.group !== null,
      );
      expect(matched.length, `${name} matches no step`).toBeGreaterThan(0);
      for (const measure of query.measures.filter((each) =>
        each.startsWith("sum("),
      ))
        expect(
          matched.some((row) => row.values[measure] !== null),
          `${name}: ${measure} reads nothing`,
        ).toBe(true);
    }
  },
);
