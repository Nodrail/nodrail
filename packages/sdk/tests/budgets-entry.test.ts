// `@nodrail/sdk/budgets` is what the control plane imports to read where a
// budget stands. It must stay pure: the run ledger (`@nodrail/sdk/ledger`)
// walks the project's files and runs git, which a server bundle would
// trace and carry for nothing. This reads the entry's import graph.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { expect, test } from "vitest";
import * as budgets from "../src/budgets.ts";

const src = join(import.meta.dirname, "../src");

/** Every module the entry loads at run time, and every node: built-in. */
function graph(entry: string) {
  const seen = new Set<string>();
  const builtins = new Set<string>();
  const queue = [entry];
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(file, "utf8");
    for (const [, typeOnly, from = ""] of text.matchAll(
      /^(?:import|export)\s+(type\s+)?[^;]*?from\s+"([^"]+)"/gms,
    )) {
      if (typeOnly) continue;
      if (from.startsWith("node:")) builtins.add(from);
      if (!from.startsWith(".")) continue;
      const path = resolve(dirname(file), from);
      queue.push(existsSync(path) ? path : `${path}.ts`);
    }
  }
  return { seen, builtins };
}

test("it loads no file, process or git code", () => {
  const { seen, builtins } = graph(join(src, "budgets.ts"));
  expect([...builtins]).toEqual([]);
  for (const ledger of ["run-ledger.ts", "ledger.ts", "job-guard.ts"])
    expect(seen.has(join(src, ledger)), ledger).toBe(false);
});

test("it gives what the server reads of budgets", () => {
  for (const name of ["covers", "explainLimit", "limitState", "dayWindow"])
    expect(typeof budgets[name as keyof typeof budgets], name).toBe("function");
});
