// The JSON Schemas shipped in schemas/, generated from the zod schemas the
// CLI and the engine validate with, so an editor (or an AI writing a setup)
// checks a file as `nodrail` will. After a schema change: pnpm schemas:update
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { Ajv2020 } from "ajv/dist/2020.js";
import { z } from "zod";
import { parseAllDocuments } from "yaml";
import { compilePolicies } from "@nodrail/sdk/yaml";
import {
  moduleManifest,
  projectManifest,
} from "../../sdk/src/project-manifest.ts";
import { resource } from "../../sdk/src/project-resources.ts";
import { contractFields, shapeName } from "../../sdk/src/shapes/grammar.ts";
import { briefDecl } from "../../sdk/src/shapes/grammar-agent.ts";
import { listItem, macroItem, versionItem } from "../../sdk/src/file-fields.ts";
import { ruleItem } from "../../sdk/src/rules-file.ts";
import {
  budgetItem,
  contractsItem,
  gateItem,
  guardItem,
} from "../../sdk/src/run-entries.ts";
import {
  pathLockItem,
  runLimitItem,
} from "../../sdk/src/compile-coordination.ts";
import { sourcesItem } from "../../sdk/src/sources-entry.ts";
import { queriesItem } from "../../sdk/src/query-entry.ts";
import {
  AGENT_KEYS,
  CONNECTION_SLOTS,
  MANIFEST_KEYS,
} from "../src/contracts/sources.ts";

const BASE = "https://unpkg.com/@nodrail/cli/schemas";

/** nodrail.yaml: the setup schema plus the contract keys the CLI accepts. */
const nodrailYaml = projectManifest.extend(
  Object.fromEntries(MANIFEST_KEYS.map((key) => [key, contractFields[key]])),
);

/** A rules file: a list of entries, each one kind. */
const rulesFile = z.array(
  z.union([
    versionItem,
    listItem,
    macroItem,
    ruleItem,
    gateItem,
    budgetItem,
    guardItem,
    runLimitItem,
    pathLockItem,
    contractsItem,
    sourcesItem,
    queriesItem,
  ]),
);

const schemas = {
  "nodrail.schema.json": [nodrailYaml, "nodrail.yaml"],
  "module.schema.json": [moduleManifest, "A module's module.yaml"],
  "resources.schema.json": [
    resource,
    "One document of a resources file: Agent, Team, Policy or PolicyBinding",
  ],
  "rules.schema.json": [rulesFile, "A rules file"],
} as const;

type Json = Record<string, unknown>;

const toJson = (schema: z.ZodType) =>
  z.toJSONSchema(schema, {
    io: "input",
    unrepresentable: "any",
    target: "draft-2020-12",
  }) as Json;

/** A schema's own JSON, without the draft line, to place inside another. */
function inline(schema: z.ZodType) {
  const { $schema: _, ...json } = toJson(schema);
  return json;
}

/** Each object schema under `json`, as it nests (anyOf, oneOf, allOf). */
function objects(json: unknown): Json[] {
  if (typeof json !== "object" || json === null) return [];
  const node = json as Json;
  const branches = ["anyOf", "oneOf", "allOf"].flatMap((key) =>
    Array.isArray(node[key]) ? (node[key] as unknown[]) : [],
  );
  return [...(node.properties ? [node] : []), ...branches.flatMap(objects)];
}

const at = (json: Json, ...path: string[]) =>
  path.reduce<unknown>((node, key) => (node as Json | undefined)?.[key], json);

/**
 * The contract slots `nodrail` reads and takes out before the setup schema
 * sees a file (contracts/sources.ts): a connection operation's `input` and
 * `output`, and an Agent's `receipt` and `brief`. Added where they go.
 */
function withSlots(file: keyof typeof schemas, json: Json) {
  if (file === "nodrail.schema.json") {
    const operation = at(
      json,
      "properties",
      "connections",
      "additionalProperties",
      "properties",
      "operations",
      "additionalProperties",
    );
    for (const node of objects(operation))
      for (const slot of CONNECTION_SLOTS)
        (node.properties as Json)[slot] = inline(shapeName);
  }
  if (file === "resources.schema.json") {
    const slots: Record<(typeof AGENT_KEYS)[number], z.ZodType> = {
      receipt: shapeName,
      brief: briefDecl,
    };
    for (const node of objects(json)) {
      const kind = at(node, "properties", "kind", "const");
      if (kind !== "Agent") continue;
      for (const spec of objects(at(node, "properties", "spec")))
        for (const key of AGENT_KEYS)
          (spec.properties as Json)[key] = inline(slots[key]);
    }
  }
  return json;
}

function generate(file: keyof typeof schemas) {
  const [schema, title] = schemas[file];
  const json = withSlots(file, toJson(schema as z.ZodType));
  return `${JSON.stringify({ ...json, $id: `${BASE}/${file}`, title }, null, 2)}\n`;
}

/** `pnpm schemas:update` runs vitest with `--mode schemas-update`. */
const updating =
  (import.meta as { env?: { MODE?: string } }).env?.MODE === "schemas-update";

const folder = join(import.meta.dirname, "../schemas");

describe.each(Object.keys(schemas) as (keyof typeof schemas)[])(
  "%s",
  (file) => {
    test("is generated from the schemas nodrail validates with", () => {
      const want = generate(file);
      if (updating) writeFileSync(join(folder, file), want);
      expect(readFileSync(join(folder, file), "utf8")).toBe(want);
    });
  },
);

test("every nodrail.yaml key the CLI reads is in the schema", () => {
  const json = JSON.parse(generate("nodrail.schema.json")) as {
    properties: Record<string, unknown>;
  };
  for (const key of MANIFEST_KEYS) expect(json.properties).toHaveProperty(key);
  expect(json.properties).toHaveProperty("jobs");
});

test("the slots nodrail takes out first are placed", () => {
  const text =
    generate("nodrail.schema.json") + generate("resources.schema.json");
  for (const slot of [...CONNECTION_SLOTS, ...AGENT_KEYS])
    expect(text).toContain(`"${slot}"`);
});

// Keeps the rules schema honest: what it describes compiles.
test("a rules file the schema describes compiles", () => {
  const text = [
    "- required_engine_version: 3",
    "- rule: Look around",
    "  command: { prefix: git status }",
    "  effect: allow",
    "- gate: Reviewed",
    "  command: { prefix: git push }",
    "  requires: [{ agent: reviewer, verdict: ship }]",
  ].join("\n");
  const value = parseAllDocuments(text)[0]!.toJS() as unknown;
  expect(rulesFile.safeParse(value).success).toBe(true);
  expect(compilePolicies([{ name: "r.yaml", text }]).ok).toBe(true);
});

/** Which schema a docs example is checked with, by its info string. */
function schemaFor(info: string): keyof typeof schemas | null {
  const [language, what = ""] = info.split(/\s+/);
  if (language !== "yaml") return null;
  if (/(^|\/)nodrail\.yaml$/.test(what)) return "nodrail.schema.json";
  if (what === "module" || /(^|\/)module\.yaml$/.test(what))
    return "module.schema.json";
  if (what === "resources" || /resources\.yaml$/.test(what))
    return "resources.schema.json";
  if (what === "rules" || /^policies\//.test(what)) return "rules.schema.json";
  return null;
}

describe("the docs' examples", () => {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  const validators = Object.fromEntries(
    (Object.keys(schemas) as (keyof typeof schemas)[]).map((file) => [
      file,
      ajv.compile(JSON.parse(generate(file)) as object),
    ]),
  );
  const docs = join(import.meta.dirname, "../docs");
  const pages = [
    "concepts.md",
    ...readdirSync(join(docs, "objects")).map((file) => `objects/${file}`),
  ];
  const examples = pages.flatMap((page) =>
    [
      ...readFileSync(join(docs, page), "utf8").matchAll(
        /^```(yaml[^\n]*)\n([\s\S]*?)^```$/gm,
      ),
    ].flatMap(([, info = "", body = ""]) => {
      const file = schemaFor(info.trim());
      return file ? [{ page, info: info.trim(), body, file }] : [];
    }),
  );

  test("there are examples of each kind to check", () => {
    for (const file of Object.keys(schemas))
      expect(
        examples.some((example) => example.file === file),
        file,
      ).toBe(true);
  });

  test("every example the CLI accepts, the JSON Schemas accept", () => {
    const refused: string[] = [];
    for (const { page, info, body, file } of examples)
      for (const document of parseAllDocuments(body)) {
        const validate = validators[file]!;
        if (!validate(document.toJS()))
          refused.push(`${page} (${info}): ${ajv.errorsText(validate.errors)}`);
      }
    expect(refused).toEqual([]);
  });

  test("a misspelled key is refused, as nodrail refuses it", () => {
    const validate = validators["nodrail.schema.json"]!;
    expect(validate({ kind: "nodrail.project/v1", import: [] })).toBe(false);
    expect(
      validate({ kind: "nodrail.project/v1", imports: ["@nodrail/read-only"] }),
    ).toBe(true);
  });
});
