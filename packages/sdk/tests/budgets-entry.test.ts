// `@nodrail/sdk/budgets` is what the control plane imports to read where a
// budget stands. It must stay pure: the run ledger (`@nodrail/sdk/ledger`)
// walks the project's files and runs git, which a server bundle would
// trace and carry for nothing. This reads the entry's import graph.
import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, resolve } from "node:path";
import { expect, test } from "vitest";
import * as budgets from "../src/budgets.ts";

const src = join(import.meta.dirname, "../src");

/**
 * Every specifier a module loads at run time: `import … from`, `export …
 * from`, a bare `import "x"` for its side effects, `import("x")` and
 * `require("x")`. `import type` and `export type` load nothing.
 */
function specifiers(text: string) {
  const code = text.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");
  const found: string[] = [];
  for (const [, typeOnly, from = ""] of code.matchAll(
    /^\s*(?:import|export)\s+(type\s+)?[^;"']*?from\s*["']([^"']+)["']/gm,
  ))
    if (!typeOnly) found.push(from);
  for (const pattern of [
    /^\s*import\s*["']([^"']+)["']/gm,
    /\bimport\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
    /\brequire\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
  ])
    for (const [, from = ""] of code.matchAll(pattern)) found.push(from);
  // A dynamic import of anything but a literal could load anything.
  if (/\bimport\s*\(\s*[^"'`\s]/.test(code)) found.push("<computed>");
  return found;
}

/** Every module the entry loads at run time, and every other specifier. */
function graph(entry: string) {
  const seen = new Set<string>();
  const outside = new Set<string>();
  const queue = [entry];
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const from of specifiers(readFileSync(file, "utf8"))) {
      if (!from.startsWith(".")) {
        outside.add(from);
        continue;
      }
      const path = resolve(dirname(file), from);
      queue.push(existsSync(path) ? path : `${path}.ts`);
    }
  }
  return { seen, outside };
}

test("it reads every way a module loads another", () => {
  expect(
    specifiers(
      [
        'import "node:fs";',
        'import type { X } from "./types.ts";',
        'import { a } from "./a.ts";',
        'export * from "./b.ts";',
        'const c = await import("./c.ts");',
        'const d = require("node:child_process");',
        "const e = await import(name);",
      ].join("\n"),
    ),
  ).toEqual([
    "./a.ts",
    "./b.ts",
    "node:fs",
    "./c.ts",
    "node:child_process",
    "<computed>",
  ]);
});

test("it loads no file, process or git code", () => {
  const { seen, outside } = graph(join(src, "budgets.ts"));
  // Packages such as zod are pure; Node's built-ins, or a load this can't
  // read, are what it must not reach.
  expect(
    [...outside].filter(
      (from) =>
        from === "<computed>" ||
        from.startsWith("node:") ||
        builtinModules.includes(from.split("/")[0]!),
    ),
  ).toEqual([]);
  for (const ledger of ["run-ledger.ts", "ledger.ts", "job-guard.ts"])
    expect(seen.has(join(src, ledger)), ledger).toBe(false);
});

test("it gives what the server reads of budgets", () => {
  for (const name of ["covers", "explainLimit", "limitState", "dayWindow"])
    expect(typeof budgets[name as keyof typeof budgets], name).toBe("function");
});
