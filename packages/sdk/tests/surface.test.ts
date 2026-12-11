// The public surface, derived from source and compared with the reviewed
// inventory in docs/design/surface.json. Adding a config key, ledger event,
// API route, MCP tool or reserved name changes the inventory, and the pull
// request justifies it against docs/design/declare-anything.md.
//
// After a justified change: pnpm surface:update
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import type { z } from "zod";
import { budgetSources } from "../src/accountable-document";
import { pathLockItem, runLimitItem } from "../src/compile-coordination";
import { BUILT_IN } from "../src/connections";
import { runLimitModes, runLimitScopes } from "../src/coordination-rules";
import {
  CHECK_PRODUCER,
  EVIDENCE_RUN_PRODUCER,
  evidenceEvent,
} from "../src/evidence";
import { listItem, macroItem, versionItem } from "../src/file-fields";
import { keySourceKinds } from "../src/keys";
import {
  budgetMetrics,
  conditionOperators,
  effects,
} from "../src/policy-schema";
import { COMMAND_WORDS_FIELD } from "../src/evaluator";
import {
  CHECK_OBSERVATION,
  moduleManifest,
  projectManifest,
} from "../src/project-manifest";
import { SESSION_AGENT, resource } from "../src/project-resources";
import { DEFAULT_RECEIPT } from "../src/receipt-block";
import { ruleItem } from "../src/rules-file";
import {
  budgetItem,
  contractsItem,
  gateItem,
  guardItem,
} from "../src/run-entries";
import { MAIN_AGENT, runEvent } from "../src/runs";
import { sourcesItem } from "../src/sources-entry";
import { queriesItem } from "../src/query-entry";
import {
  PRODUCER_CLASSES,
  SERVER_ROLES,
  caseDecl,
  contractManifest,
  lockDecl,
} from "../src/shapes/grammar";
import { agentResource } from "../src/shapes/grammar-agent";
import { CLASSIFICATIONS, ROLES } from "../src/shapes/types";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const SNAPSHOT = join(repo, "docs/design/surface.json");
const RULE = "docs/design/declare-anything.md";

type Schema = z.ZodType;
type Def = {
  type: string;
  shape?: Record<string, Schema>;
  innerType?: Schema;
  element?: Schema;
  valueType?: Schema;
  options?: Schema[];
  items?: Schema[];
  left?: Schema;
  right?: Schema;
  in?: Schema;
  out?: Schema;
  getter?: () => Schema;
};
const defOf = (schema: Schema) =>
  (schema as unknown as { _zod: { def: Def } })._zod.def;

/**
 * A node's children, each with the path it adds: a key, `[]` for a list's
 * items, `*` for a map's values; null where a wrapper or union passes
 * through to the same path.
 */
function childrenOf(def: Def, at: string): [string | null, Schema][] {
  const key = (name: string) => (at ? `${at}.${name}` : name);
  switch (def.type) {
    case "object":
      return Object.entries(def.shape ?? {}).map(([name, child]) => [
        key(name),
        child,
      ]);
    case "array":
      return [[`${at}[]`, def.element as Schema]];
    case "tuple":
      return (def.items ?? []).map((item) => [`${at}[]`, item]);
    case "record":
      return [[key("*"), def.valueType as Schema]];
    case "lazy":
      return [[null, (def.getter as () => Schema)()]];
    default:
      // Unions, intersections, pipes and wrappers such as optional.
      return [
        ...(def.options ?? []),
        def.left,
        def.right,
        def.in,
        def.out,
        def.innerType,
      ]
        .filter((child): child is Schema => child !== undefined)
        .map((child) => [null, child]);
  }
}

/**
 * Every key path a schema accepts, such as `requires[].where.*`. A
 * recursive schema stops where it repeats.
 */
function keyPaths(schema: Schema) {
  const found = new Set<string>();
  const walk = (node: Schema, at: string, seen: ReadonlySet<Schema>) => {
    if (seen.has(node)) return;
    const inside = new Set(seen).add(node);
    for (const [path, child] of childrenOf(defOf(node), at)) {
      if (path !== null) found.add(path);
      walk(child, path ?? at, inside);
    }
  };
  walk(schema, "", new Set());
  return [...found].sort();
}

const merged = (...schemas: Schema[]) =>
  [...new Set(schemas.flatMap(keyPaths))].sort();

const literal = (schema: Schema, key: string) => {
  const field = defOf(schema).shape?.[key];
  const values = field
    ? (defOf(field) as Def & { values?: unknown[] }).values
    : undefined;
  if (!values || values.length !== 1)
    throw new Error(`Expected a single ${key} literal in a schema option`);
  return String(values[0]);
};

const optionsOf = (schema: Schema) => {
  const options = defOf(schema).options;
  if (!options) throw new Error("Expected a union schema");
  return options;
};

/** 1. What nodrail.yaml, rule files, resources, modules and the lock accept. */
function configSurface() {
  const resources = Object.fromEntries(
    optionsOf(resource).map((option) => {
      const kind = literal(option, "kind");
      // An Agent's contract slots (receipt, brief) are read by the grammar.
      const extra = kind === "Agent" ? [agentResource] : [];
      return [`resource ${kind}`, merged(option, ...extra)];
    }),
  );
  return {
    "nodrail.yaml": merged(projectManifest, contractManifest),
    "module manifest": keyPaths(moduleManifest),
    ...resources,
    "rule file: required_engine_version": keyPaths(versionItem),
    "rule file: list": keyPaths(listItem),
    "rule file: macro": keyPaths(macroItem),
    "rule file: rule": keyPaths(ruleItem),
    "rule file: gate": keyPaths(gateItem),
    "rule file: budget": keyPaths(budgetItem),
    "rule file: guard": keyPaths(guardItem),
    "rule file: run_limit": keyPaths(runLimitItem),
    "rule file: path_lock": keyPaths(pathLockItem),
    "rule file: contracts": keyPaths(contractsItem),
    "rule file: sources": keyPaths(sourcesItem),
    "rule file: queries": keyPaths(queriesItem),
    "lock: contracts": keyPaths(lockDecl),
    "contract test case": keyPaths(caseDecl),
  };
}

/** 2. Every event the local ledgers write or read, with its fields. */
function ledgerSurface() {
  const events = [...optionsOf(runEvent), evidenceEvent].map(
    (event) => [literal(event, "type"), keyPaths(event)] as const,
  );
  return Object.fromEntries(
    events.sort(([a], [b]) => a.localeCompare(b)),
  ) as Record<string, string[]>;
}

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

/** 3. Every public API route, as `METHOD /api/v1/...`. */
function apiSurface() {
  const base = join(repo, "apps/web/src/app/api/v1");
  const routes: string[] = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (/^route\.(ts|tsx|js|mjs)$/.test(entry.name)) {
        const source = readFileSync(path, "utf8");
        const exported = new Set<string>();
        for (const [, name = ""] of source.matchAll(
          /^export\s+(?:const|let|(?:async\s+)?function)\s+([A-Z]+)\b/gm,
        ))
          exported.add(name);
        for (const [, list = ""] of source.matchAll(/^export\s*\{([^}]*)\}/gm))
          for (const part of list.split(","))
            exported.add(
              part
                .trim()
                .split(/\s+as\s+/)
                .pop() ?? "",
            );
        const methods = METHODS.filter((method) => exported.has(method));
        const url = `/api/v1/${relative(base, directory).split(/[\\/]/).join("/")}`;
        if (!methods.length)
          throw new Error(`${relative(repo, path)}: no HTTP method exported`);
        for (const method of methods)
          routes.push(`${method} ${url.replace(/\/$/, "")}`);
      }
    }
  };
  visit(base);
  return routes.sort();
}

/**
 * 4. Every MCP tool `nodrail mcp` registers, and where: `local` without a
 * token, `cloud` with one. Read from the source as a call graph of its
 * top-level functions, from `serverFor`, the command's entry.
 */
function mcpSurface() {
  const base = join(repo, "packages/cli/src/mcp");
  const bodies = new Map<string, string>();
  for (const file of readdirSync(base).filter((name) => name.endsWith(".ts"))) {
    const source = readFileSync(join(base, file), "utf8");
    const starts = [
      ...source.matchAll(
        /^(?:export\s+)?(?:(?:async\s+)?function\s+(\w+)|const\s+(\w+)\s*=\s*(?:async\s+)?\()/gm,
      ),
    ];
    starts.forEach((match, index) => {
      const name = match[1] ?? match[2] ?? "";
      const end = starts[index + 1]?.index ?? source.length;
      bodies.set(name, source.slice(match.index, end));
    });
    const literalTools = source.match(/registerTool\(\s*"[^"]+"/g)?.length ?? 0;
    const allTools = source.match(/registerTool\(/g)?.length ?? 0;
    if (literalTools !== allTools)
      throw new Error(
        `packages/cli/src/mcp/${file}: name each MCP tool with a string literal, so the surface test can read it`,
      );
  }
  const toolsOf = (body: string) =>
    [...body.matchAll(/registerTool\(\s*"([^"]+)"/g)].map(
      ([, name = ""]) => name,
    );
  const callsOf = (name: string, body: string) =>
    [...body.matchAll(/\b(\w+)\(/g)]
      .map(([, called = ""]) => called)
      .filter((called) => called !== name && bodies.has(called));
  const reach = (from: string, skip: string) => {
    const tools = new Set<string>();
    const seen = new Set<string>([skip]);
    const visit = (name: string) => {
      if (seen.has(name)) return;
      seen.add(name);
      const body = bodies.get(name) ?? "";
      for (const tool of toolsOf(body)) tools.add(tool);
      for (const called of callsOf(name, body)) visit(called);
    };
    visit(from);
    return tools;
  };
  for (const name of ["serverFor", "createServer", "createLocalServer"])
    if (!bodies.has(name))
      throw new Error(
        `packages/cli/src/mcp has no ${name}: update mcpSurface in packages/sdk/tests/surface.test.ts`,
      );
  const local = reach("serverFor", "createServer");
  const cloud = reach("serverFor", "createLocalServer");
  const all = new Set([...bodies.values()].flatMap((body) => toolsOf(body)));
  return Object.fromEntries(
    [...all]
      .sort()
      .map((tool) => [
        tool,
        [
          ...(cloud.has(tool) ? ["cloud"] : []),
          ...(local.has(tool) ? ["local"] : []),
        ],
      ]),
  ) as Record<string, string[]>;
}

/** 5. Names and values the engine itself reserves or special-cases. */
function reservedSurface() {
  return {
    "shape property roles": [...ROLES],
    "shape classifications": [...CLASSIFICATIONS],
    "evidence producer classes": [...PRODUCER_CLASSES],
    "notification roles": [...SERVER_ROLES],
    "fixed receipt keys": Object.entries(DEFAULT_RECEIPT)
      .flatMap(([key, { holds }]) =>
        holds === "words" ? [key, `${key}[]`] : [key],
      )
      .sort(),
    "built-in tool names": [...BUILT_IN].sort(),
    "agent names": [MAIN_AGENT, SESSION_AGENT].filter(
      (name, index, all) => all.indexOf(name) === index,
    ),
    "rule effects": [...effects],
    "rule condition operators": [...conditionOperators],
    "fields the engine reads from a call itself": [COMMAND_WORDS_FIELD],
    "budget metrics": [...budgetMetrics],
    "budget sources": [...budgetSources],
    "key source kinds": [...keySourceKinds],
    "run limit scopes": [...runLimitScopes],
    "run limit modes": [...runLimitModes],
    "check observation fields": [...CHECK_OBSERVATION],
    "local evidence producer ids": [CHECK_PRODUCER, EVIDENCE_RUN_PRODUCER],
  };
}

const surface = () => ({
  config: configSurface(),
  ledger: ledgerSurface(),
  api: apiSurface(),
  mcp: mcpSurface(),
  reserved: reservedSurface(),
});

/**
 * Each leaf as one line, `config › nodrail.yaml › connect.url`; an empty
 * list is a line of its own, so a key with no items still counts.
 */
function lines(value: unknown, at: string[] = []): string[] {
  if (Array.isArray(value))
    return value.length
      ? value.map((item) => [...at, String(item)].join(" › "))
      : [at.join(" › ")];
  if (value && typeof value === "object")
    return Object.entries(value).flatMap(([key, child]) =>
      key.startsWith("$") ? [] : lines(child, [...at, key]),
    );
  return [[...at, String(value)].join(" › ")];
}

const HEADER = {
  $comment: `The public surface, derived from source by packages/sdk/tests/surface.test.ts. Every addition is justified against ${RULE} and reviewed by a maintainer. Regenerate with: pnpm surface:update`,
};

test("the public surface matches docs/design/surface.json", () => {
  const current = { ...HEADER, ...surface() };
  if (import.meta.env?.MODE === "surface-update") {
    writeFileSync(SNAPSHOT, `${JSON.stringify(current, null, 2)}\n`);
    return;
  }
  const recorded: unknown = existsSync(SNAPSHOT)
    ? JSON.parse(readFileSync(SNAPSHOT, "utf8"))
    : {};
  const before = new Set(lines(recorded));
  const now = new Set(lines(current));
  const added = [...now].filter((line) => !before.has(line));
  const removed = [...before].filter((line) => !now.has(line));
  const message = [
    "The public surface changed (+ added, - removed):",
    ...added.map((line) => `  + ${line}`),
    ...removed.map((line) => `  - ${line}`),
    `New surface needs a justification in the pull request against ${RULE}:`,
    "which primitive it extends or which adapter it adds, and why a recipe",
    "can't do it. Then run `pnpm surface:update` and commit",
    "docs/design/surface.json for a maintainer's review.",
  ].join("\n");
  expect(added.length + removed.length, message).toBe(0);
});

test("the walker reads nested, listed and mapped keys", () => {
  // Guards the walker itself, so an empty surface never passes by accident.
  expect(keyPaths(gateItem)).toContain("requires[].where.*");
  expect(keyPaths(projectManifest)).toContain("connect.decide");
  expect(keyPaths(contractManifest)).toContain("shapes.*.properties.*.role");
  expect(Object.keys(mcpSurface()).length).toBeGreaterThan(0);
  expect(apiSurface().length).toBeGreaterThan(0);
});
