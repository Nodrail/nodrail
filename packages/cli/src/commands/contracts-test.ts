// `nodrail contracts test --cases <file>`: contract test cases (C06) run
// against the project's contracts, offline, as the lock compiles them.
import { resolve } from "node:path";
import { parse } from "yaml";
import type { Command } from "../context.ts";
import { CliError, UsageError } from "../io.ts";
import { bundledCatalog } from "../project/catalog.ts";
import { MANIFEST_FILE } from "../project/lockfile.ts";
import { readProject, resolveWithContracts } from "../project/project.ts";
import { readBounded } from "../read-bounded.ts";

const MAX_CASES_FILE = 1024 * 1024;

/** The cases in a file: a list, or `cases:` holding one. */
function readCases(cwd: string, file: string): unknown[] {
  const path = resolve(cwd, file);
  let bytes: Buffer | null;
  try {
    bytes = readBounded(path, MAX_CASES_FILE);
  } catch {
    throw new CliError(`No file ${file}.`);
  }
  if (bytes === null)
    throw new CliError(`${file} is over ${MAX_CASES_FILE} bytes.`);
  let read: unknown;
  try {
    read = parse(bytes.toString("utf8"));
  } catch (error) {
    throw new CliError(`${file} isn't YAML: ${(error as Error).message}`);
  }
  const cases = Array.isArray(read)
    ? read
    : typeof read === "object" && read !== null && "cases" in read
      ? (read as { cases: unknown }).cases
      : null;
  if (!Array.isArray(cases))
    throw new CliError(`${file} holds no cases: a list, or cases: with one.`);
  return cases;
}

/** `nodrail contracts test --cases <file>`: each case against the project's contracts. */
export function testCases(command: Command, usage: string) {
  const file = command.values.cases;
  if (command.args.length !== 1 || typeof file !== "string")
    throw new UsageError(usage);
  const cases = readCases(command.io.cwd, file);
  const root = command.io.cwd;
  const project = readProject(root);
  if (project.manifest === null)
    throw new CliError(`No ${MANIFEST_FILE} here.`);
  const { tested } = resolveWithContracts({
    root,
    manifest: project.manifest,
    previous: project.lock,
    catalog: bundledCatalog(),
    cases,
  });
  const { cases: results, failures, problems } = tested!;
  const rows = results.map((result, index) => ({
    name: result.name,
    passed: result.passed,
    failure: failures.get(index) ?? null,
  }));
  const failed = rows.filter((row) => !row.passed).length;
  command.print({ cases: rows, problems, failed }, () =>
    [
      ...rows.map((row) =>
        row.passed ? `pass  ${row.name}` : `FAIL  ${row.failure}`,
      ),
      ...problems.map((problem) => `error ${problem}`),
      `${rows.length - failed} of ${rows.length} passed${problems.length ? `; ${problems.length} problems` : ""}.`,
    ].join("\n"),
  );
  if (failed || problems.length)
    throw new CliError(
      `${failed} case${failed === 1 ? "" : "s"} failed${problems.length ? `, and ${problems.length} couldn't run` : ""}.`,
    );
}
