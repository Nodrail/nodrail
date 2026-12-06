// Released surfaces are sugar: gate `verdicts:`, the receipt roles and the
// fixed `nodrail-receipt` block, and the budget measures compile to the
// general forms (`where` on paths, `sum` of a path per partition). This
// pins what every rule file, nodrail.yaml and contract fixture in the
// repository, and in @nodrail/sdk 0.12.0 (tests/fixtures/released), compiles
// to and decides on sample steps, receipts and runs, so the general engine
// can't decide anything differently from the one that shipped.
//
// NODRAIL_SUGAR_UPDATE=1 rewrites the expected answers; only ever from code
// that is known to behave as released. NODRAIL_RELEASED_TREE=<dir> rewrites
// the released sources from a `git archive @nodrail/sdk@0.12.0` tree.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { expect, test } from "vitest";
import { parse } from "yaml";
import { bindFile } from "../src/project-bind";
import { standIns } from "../src/project-manifest";
import { compileContracts } from "../src/shapes/index";
import { compilePolicies } from "../src/yaml";
import {
  codeBlocks,
  decisions,
  digests,
  filesUnder,
  receiptDecisions,
  sha,
} from "./support/sugar";

type Source = { name: string; kind: "rules" | "contracts"; text: string };

const repo = join(import.meta.dirname, "../../..");
const released = join(import.meta.dirname, "fixtures/released");
const expectedFile = join(released, "sugar-conformance.json");
const releasedFile = join(released, "sources-0.12.0.json");

/** A module's rule file with its parameters bound to stand-ins, as `plan` checks it. */
function bound(root: string, path: string) {
  const text = readFileSync(join(root, path), "utf8");
  const manifest = join(root, dirname(dirname(path)), "module.yaml");
  if (!existsSync(manifest)) return text;
  const { parameters = {} } = parse(readFileSync(manifest, "utf8")) as {
    parameters?: Record<string, { type: keyof typeof standIns }>;
  };
  return bindFile(
    text,
    Object.fromEntries(
      Object.entries(parameters).map(([key, { type }]) => [
        key,
        standIns[type],
      ]),
    ),
  );
}

/** Every rule file and contracts document in a tree, as written. */
function collect(root: string): Source[] {
  const read = (path: string) => readFileSync(join(root, path), "utf8");
  const sources: Source[] = [];
  const pages = [
    "README.md",
    "packages/sdk/README.md",
    "packages/cli/README.md",
    ...filesUnder(root, "packages/sdk/docs", /\.md$/),
    ...filesUnder(root, "packages/cli/docs", /\.md$/),
  ].filter((page) => existsSync(join(root, page)));
  for (const page of pages)
    codeBlocks(read(page)).forEach(({ info, body, index }) => {
      if (info === "yaml" && !/^- name:/m.test(body))
        sources.push({ name: `${page}#${index}`, kind: "rules", text: body });
      if (info === "yaml contracts")
        sources.push({
          name: `${page}#${index}`,
          kind: "contracts",
          text: body,
        });
    });
  const rules = [
    ...filesUnder(root, "packages/cli/catalog", /policies\/[^/]+\.ya?ml$/),
    ...filesUnder(root, "packages/cli/examples", /policies\/[^/]+\.ya?ml$/),
    ...filesUnder(
      root,
      "packages/sdk/examples",
      /rules(\.yaml|\/[^/]+\.yaml)$/,
    ),
  ];
  for (const path of rules)
    sources.push({ name: path, kind: "rules", text: bound(root, path) });
  for (const path of filesUnder(
    root,
    "packages/sdk/tests/fixtures/contracts",
    /\.yaml$/,
  ))
    sources.push({ name: path, kind: "contracts", text: read(path) });
  return sources;
}

const yaml = (text: string) =>
  parse(text, {
    schema: "core",
    uniqueKeys: true,
    maxAliasCount: 50,
  }) as Record<string, unknown>;

type Resource = {
  kind?: string;
  metadata?: { name?: string };
  spec?: { receipt?: string; brief?: unknown };
};

/** Each Agent's receipt and brief, as a contracts entry picks them. */
function agentsOf(resources: Resource[]) {
  const agents: Record<string, Record<string, unknown>> = {};
  for (const { kind, metadata, spec = {} } of resources)
    if (kind === "Agent" && metadata?.name)
      agents[metadata.name] = {
        ...(spec.receipt ? { receipt: spec.receipt } : {}),
        ...(spec.brief ? { brief: spec.brief } : {}),
      };
  return agents;
}

/** A contracts document as the hook's rule file carries it, with its policy. */
function contractsPolicy(doc: Record<string, unknown>) {
  const manifest = (doc["nodrail.yaml"] ?? {}) as Record<string, unknown>;
  const agents = agentsOf((doc.resources ?? []) as Resource[]);
  const contracts = Object.fromEntries(
    ["shapes", "receipts", "evidence", "keys"]
      .filter((key) => manifest[key] !== undefined)
      .map((key) => [key, manifest[key]]),
  );
  const policy = (doc.policy ?? []) as Record<string, unknown>[];
  const [first, ...rest] = policy;
  const declared = first && "required_engine_version" in first;
  return [
    declared ? first : { required_engine_version: 6 },
    { contracts: { ...contracts, agents } },
    ...(declared ? rest : policy),
  ];
}

function answer(source: Source) {
  if (source.kind === "rules") {
    const compiled = compilePolicies([
      { name: source.name, text: source.text },
    ]);
    if (!compiled.ok)
      return { issues: compiled.issues.map((issue) => issue.message).sort() };
    return {
      document: sha(compiled.document),
      digests: digests(compiled.document),
      decisions: decisions(compiled.document),
    };
  }
  const doc = yaml(source.text);
  const fixture =
    "nodrail.yaml" in doc
      ? doc
      : { "nodrail.yaml": doc, resources: doc.resources };
  const contracts = compileContracts({
    ...fixture,
    manifest: fixture["nodrail.yaml"],
  } as never);
  if (!fixture.policy)
    return {
      issues: contracts.issues.map(
        (issue) => `${issue.code}@${issue.path.join(".")}`,
      ),
      digests: digests(contracts.contracts),
      shapes: sha(contracts.contracts?.shapes ?? null),
    };
  const policy = compilePolicies([
    {
      name: source.name,
      text: JSON.stringify(contractsPolicy(fixture as Record<string, unknown>)),
    },
  ]);
  return {
    issues: contracts.issues.map(
      (issue) => `${issue.code}@${issue.path.join(".")}`,
    ),
    digests: digests(contracts.contracts),
    shapes: sha(contracts.contracts?.shapes ?? null),
    ...(policy.ok
      ? {
          document: sha(policy.document),
          decisions: decisions(policy.document),
        }
      : { policy: policy.issues.map((issue) => issue.message) }),
  };
}

test("released sugar decides as it did, on every declaration in the repository and in 0.12.0", () => {
  if (process.env.NODRAIL_RELEASED_TREE) {
    const now = new Set(collect(repo).map((source) => source.text));
    const kept = collect(process.env.NODRAIL_RELEASED_TREE).filter(
      (source) => !now.has(source.text),
    );
    writeFileSync(releasedFile, `${JSON.stringify(kept, null, 1)}\n`);
  }
  const releasedSources = (
    JSON.parse(readFileSync(releasedFile, "utf8")) as Source[]
  ).map((source) => ({ ...source, name: `0.12.0:${source.name}` }));
  const sources = [...collect(repo), ...releasedSources];
  const actual = {
    receipts: receiptDecisions(),
    sources: Object.fromEntries(
      sources.map((source) => [source.name, answer(source)]),
    ),
  };
  if (process.env.NODRAIL_SUGAR_UPDATE)
    writeFileSync(expectedFile, `${JSON.stringify(actual, null, 1)}\n`);
  const expected = JSON.parse(
    readFileSync(expectedFile, "utf8"),
  ) as typeof actual;
  // A source added since is checked on its own; every pinned one must hold.
  expect(actual.receipts).toEqual(expected.receipts);
  for (const [name, pinned] of Object.entries(expected.sources))
    expect(actual.sources[name], relative(repo, name)).toEqual(pinned);
  // The pins are not empty: real gates, budgets and receipts were decided.
  const decided = Object.values(expected.sources).flatMap(
    (each) => ("decisions" in each ? each.decisions : []) ?? [],
  );
  expect(decided.length).toBeGreaterThan(150);
  expect(releasedSources.length).toBeGreaterThan(0);
});
