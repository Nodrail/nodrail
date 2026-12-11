// The object reference (docs/objects/) against the source:
// 1. every field path the public surface accepts (docs/design/surface.json,
//    "config") has a row in the Fields table of its object's page, and every
//    row names a path that exists, so the reference neither misses nor
//    invents a field;
// 2. every YAML example on those pages and in docs/concepts.md says what it
//    is and passes the check it would meet for real: a project's files are
//    planned as `nodrail plan` plans them, a rule file is compiled, a
//    resource or module manifest is parsed by its schema.
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { parseAllDocuments } from "yaml";
import { compilePolicies } from "@nodrail/sdk/yaml";
import { moduleManifest } from "../../sdk/src/project-manifest.ts";
import { resource } from "../../sdk/src/project-resources.ts";
import { compileContracts } from "../src/contracts/engine.ts";
import { planProject } from "../src/project/project.ts";

const docs = join(import.meta.dirname, "../docs");
const objects = join(docs, "objects");
const surface = (
  JSON.parse(
    readFileSync(
      join(import.meta.dirname, "../../../docs/design/surface.json"),
      "utf8",
    ),
  ) as { config: Record<string, string[]> }
).config;

/** The page each part of nodrail.yaml is documented on, by its top key. */
const MANIFEST_PAGES: Record<string, string> = {
  kind: "project.md",
  id: "project.md",
  imports: "project.md",
  runtime: "project.md",
  runtimes: "project.md",
  team: "project.md",
  resources: "project.md",
  start: "project.md",
  links: "project.md",
  tested: "project.md",
  connections: "connections.md",
  agentConnections: "connections.md",
  plugins: "plugins.md",
  agentPlugins: "plugins.md",
  shapes: "shapes.md",
  receipts: "receipts.md",
  evidence: "evidence.md",
  memory: "memory.md",
  files: "files.md",
  inventory: "inventory.md",
  keys: "keys.md",
  checks: "checks.md",
  jobs: "jobs.md",
  notifications: "notifications.md",
  queries: "queries.md",
  views: "views.md",
  insights: "insights.md",
  telemetry: "telemetry.md",
  observe: "observe.md",
  connect: "connect.md",
};

/** The pages each other surface group is documented on. */
const GROUP_PAGES: Record<string, string[]> = {
  "module manifest": ["modules.md", "skill.md"],
  "resource Agent": ["agent.md", "skill.md"],
  "resource Team": ["team.md"],
  "resource Policy": ["rules.md"],
  "resource PolicyBinding": ["rules.md"],
  "rule file: required_engine_version": ["rules.md"],
  "rule file: list": ["rules.md"],
  "rule file: macro": ["rules.md"],
  "rule file: rule": ["rules.md"],
  "rule file: gate": ["gates.md", "rules.md"],
  "rule file: budget": ["budgets.md", "rules.md"],
  "rule file: guard": ["guards.md", "rules.md"],
  "rule file: run_limit": ["run-limits.md", "rules.md"],
  "rule file: path_lock": ["path-locks.md", "rules.md"],
  "rule file: contracts": ["rules.md"],
  "rule file: sources": ["rules.md"],
  "rule file: queries": ["rules.md", "queries.md"],
  "lock: contracts": ["shapes.md"],
  "contract test case": ["shapes.md"],
};

/** Each surface path with the pages that may document it. */
function placesOf() {
  const places: { group: string; path: string; pages: string[] }[] = [];
  for (const [group, paths] of Object.entries(surface))
    for (const path of paths) {
      const top = path.split(/[.[]/)[0]!;
      const pages =
        group === "nodrail.yaml"
          ? MANIFEST_PAGES[top] && [MANIFEST_PAGES[top]]
          : GROUP_PAGES[group];
      if (!pages) throw new Error(`No page documents ${group} ${top}`);
      places.push({ group, path, pages });
    }
  return places;
}

/** Every page and the surface paths it may document. */
function pathsByPage() {
  const pages = new Map<string, Set<string>>();
  for (const { path, pages: on } of placesOf())
    for (const page of on)
      pages.set(page, (pages.get(page) ?? new Set()).add(path));
  return pages;
}

/** A path with `<name>` placeholders as `*` and no `[]`, as compared. */
const normal = (path: string) =>
  path.replace(/<[^>]+>/g, "*").replace(/\[\]/g, "");

const read = (file: string) => readFileSync(file, "utf8");

/** The first code span of each table row in the page's Fields section. */
function documented(text: string) {
  const at = text.search(/^## Fields$/m);
  if (at < 0) return [];
  const rest = text.slice(at + 1);
  const end = rest.search(/^## /m);
  const section = end < 0 ? rest : rest.slice(0, end);
  return [...section.matchAll(/^\| `([^`]+)`/gm)].map(([, path = ""]) => path);
}

const pageFiles = readdirSync(objects).filter((file) => file.endsWith(".md"));

describe("the Fields tables", () => {
  const byPage = pathsByPage();

  test("every page the surface maps to exists, and has a Fields section", () => {
    for (const page of byPage.keys()) {
      expect(pageFiles).toContain(page);
      expect(read(join(objects, page)), page).toMatch(/^## Fields$/m);
    }
  });

  test("every row names a field that exists on its page's objects", () => {
    const invented: string[] = [];
    for (const page of pageFiles) {
      const known = new Set([...(byPage.get(page) ?? [])].map(normal));
      for (const path of documented(read(join(objects, page))))
        if (!known.has(normal(path))) invented.push(`${page}: ${path}`);
    }
    expect(invented).toEqual([]);
  });

  test("every field the surface accepts has a row", () => {
    const rows = new Map(
      pageFiles.map((page) => [
        page,
        documented(read(join(objects, page))).map(normal),
      ]),
    );
    const missing: string[] = [];
    for (const { group, path, pages } of placesOf()) {
      const want = normal(path);
      const covered = pages.some((page) =>
        (rows.get(page) ?? []).some(
          (row) => row === want || row.startsWith(`${want}.`),
        ),
      );
      if (!covered) missing.push(`${pages.join(" or ")} (${group}): ${path}`);
    }
    expect(missing).toEqual([]);
  });
});

type Block = { info: string; body: string; section: string };

/** Each fenced block with its info string and the heading it is under. */
function blocks(text: string): Block[] {
  const found: Block[] = [];
  let section = "";
  let fence: { marker: string; info: string; lines: string[] } | null = null;
  for (const line of text.split("\n")) {
    if (fence) {
      if (line.trim() === fence.marker) {
        found.push({ info: fence.info, body: fence.lines.join("\n"), section });
        fence = null;
      } else fence.lines.push(line);
      continue;
    }
    const open = /^(`{3,}|~{3,})(.*)$/.exec(line);
    if (open) fence = { marker: open[1]!, info: open[2]!.trim(), lines: [] };
    else if (/^#{1,6} /.test(line)) section = line;
  }
  return found;
}

/** What a YAML block's info string says it is: a file's path, or a kind. */
const STANDALONE = ["rules", "resources", "module", "grammar"] as const;

function checkStandalone(kind: string, body: string) {
  switch (kind) {
    case "rules": {
      const compiled = compilePolicies([{ name: "rules.yaml", text: body }]);
      return compiled.ok ? [] : compiled.issues.map((issue) => issue.message);
    }
    case "resources":
      return parseAllDocuments(body).flatMap((document) => {
        const parsed = resource.safeParse(document.toJS());
        return parsed.success ? [] : [parsed.error.message];
      });
    case "module": {
      const parsed = moduleManifest.safeParse(
        parseAllDocuments(body)[0]?.toJS(),
      );
      return parsed.success ? [] : [parsed.error.message];
    }
    default: {
      // Grammar the engine compiles that `nodrail plan` doesn't accept yet:
      // the manifest, then any Agent resources it names, as more documents.
      const [manifest, ...resources] = parseAllDocuments(body).map((document) =>
        document.toJS(),
      );
      const compiled = compileContracts({ manifest, resources });
      return compiled.issues.map(
        (issue) => `${issue.path.join(".")}: ${issue.message}`,
      );
    }
  }
}

/** Plans the files of one example as `nodrail plan` would, or says why not. */
function plan(files: Block[]) {
  const root = mkdtempSync(join(tmpdir(), "nodrail-objects-"));
  for (const file of files) {
    const path = join(root, file.info.split(/\s+/)[1]!);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${file.body}\n`);
  }
  const manifest = files.find((file) => / nodrail\.yaml$/.test(file.info))!;
  try {
    planProject({ root, manifest: `${manifest.body}\n`, previous: null });
    return [];
  } catch (error) {
    return [(error as Error).message];
  }
}

const examplePages = [
  ...pageFiles.map((file) => join("objects", file)),
  "concepts.md",
];

describe.each(examplePages)("%s", (page) => {
  const found = blocks(read(join(docs, page)));
  const yaml = found.filter((block) => /^yaml\b/.test(block.info));

  test("each YAML example says what it is", () => {
    const unnamed = yaml
      .filter((block) => {
        const [, what = ""] = block.info.split(/\s+/);
        return !(
          (STANDALONE as readonly string[]).includes(what) ||
          /^[A-Za-z0-9._/-]+\.ya?ml$/.test(what)
        );
      })
      .map((block) => `${block.section}: ${block.info}`);
    expect(unnamed).toEqual([]);
  });

  test("its examples are valid", () => {
    const problems: string[] = [];
    const sections = new Map<string, Block[]>();
    for (const block of found) {
      const [language = "", what = ""] = block.info.split(/\s+/);
      if (
        language === "yaml" &&
        (STANDALONE as readonly string[]).includes(what)
      )
        problems.push(
          ...checkStandalone(what, block.body).map(
            (issue) => `${block.section} (${what}): ${issue}`,
          ),
        );
      else if (
        ["yaml", "markdown", "js", "json"].includes(language) &&
        /^[A-Za-z0-9._/-]+$/.test(what)
      )
        sections.set(block.section, [
          ...(sections.get(block.section) ?? []),
          block,
        ]);
    }
    for (const [section, files] of sections) {
      if (!files.some((file) => / nodrail\.yaml$/.test(file.info))) {
        problems.push(`${section}: files with no nodrail.yaml to plan them`);
        continue;
      }
      problems.push(...plan(files).map((issue) => `${section}: ${issue}`));
    }
    expect(problems).toEqual([]);
  });
});

test("the reference has examples to check, so the tests above can't pass empty", () => {
  const planned = examplePages.flatMap((page) =>
    blocks(read(join(docs, page))).filter((block) =>
      / nodrail\.yaml$/.test(block.info),
    ),
  );
  expect(planned.length).toBeGreaterThan(20);
});
