// Reading and compiling `run_limit` and `path_lock` entries (engine level 6).
// What they mean and how they are enforced is in coordination-rules.ts.
import { z } from "zod";
import {
  COORDINATION_ENGINE_LEVEL,
  LIMIT_PER,
  MAX_ACTIVE_RUNS,
  MAX_LOCK_GLOBS,
  limitCount,
  limitPer,
  pathLock,
  runLimit,
  runLimitCounts,
  runLimitMissing,
  runLimitModes,
  runLimitScope,
  unreachableModes,
  type PathLock,
  type RunLimit,
} from "./coordination-rules.ts";
import { briefFieldProblem } from "./brief-group-field.ts";
import { callsOf, machineProblem, waitProblem } from "./compile-call-limits.ts";
import type {
  Compiling as RuleCompiling,
  RuleCompiler,
} from "./compile-runs.ts";
import { ruleFields } from "./file-fields.ts";
import { UNREACHABLE_ENGINE_LEVEL } from "./policy-schema.ts";
import type { KeyDeclarations } from "./keys.ts";
import { pick, type Place, type Where } from "./positions.ts";
import type { BriefContract } from "./shapes/brief.ts";
import type { Collector, CompiledRule, State } from "./rules-file.ts";

const shared = {
  id: z.string().optional(),
  title: z.string().max(120).optional(),
  desc: z.string().max(500).optional(),
  enabled: z.boolean().optional(),
};

const runLimitFields = {
  ...shared,
  max_active_runs: z.number().optional(),
  across: runLimitScope.optional(),
  per: z.string().optional(),
  count: z.enum(runLimitCounts).optional(),
  missing: z.enum(runLimitMissing).optional(),
  mode: z.enum(runLimitModes).optional(),
  unreachable: z.enum(unreachableModes).optional(),
  // Engine level 12: seconds a call waits for a slot before it is denied.
  wait: z.number().optional(),
  // With `count: calls` (engine level 12): which calls hold a slot, as a
  // rule with the same fields matches them.
  tool: ruleFields.tool,
  operation: ruleFields.operation,
  resource: ruleFields.resource,
  command: ruleFields.command,
  condition: ruleFields.condition,
};

const pathLockFields = {
  ...shared,
  exclusive_paths: z.array(z.string()).optional(),
};

const overrides = (fields: object) =>
  z
    .partialRecord(
      z.enum(Object.keys(fields) as [string, ...string[]]),
      z.literal("replace"),
    )
    .optional();

export const runLimitItem = z.strictObject({
  run_limit: z.string().min(1).max(200),
  ...runLimitFields,
  override: overrides(runLimitFields),
});

export const pathLockItem = z.strictObject({
  path_lock: z.string().min(1).max(200),
  ...pathLockFields,
  override: overrides(pathLockFields),
});

type Located<T> = T & Place & { locate: Where };
export type RunLimitEntry = Located<
  Omit<z.infer<typeof runLimitItem>, "override">
>;
export type PathLockEntry = Located<
  Omit<z.infer<typeof pathLockItem>, "override">
>;

/** What compiling coordination entries needs from the rest of the compiler. */
export type Compiling = {
  runLimits: ReadonlyMap<string, RunLimitEntry>;
  pathLocks: ReadonlyMap<string, PathLockEntry>;
  levels: ReadonlyMap<string, number> | undefined;
  collector: Collector;
  slug: (text: string) => string;
  /** Ids rules, gates and budgets already use: a decision names one entry. */
  taken: Set<string>;
  /** Declared briefs by agent, which a limit's `per: brief.<field>` must be in. */
  briefs: Readonly<Record<string, BriefContract>>;
  /** Declared keys, which a limit's `per: key.<name>` must name. */
  keys: Readonly<KeyDeclarations>;
  /** The rule compiler, which compiles a calls limit's matcher as a rule's. */
  rules?: { compiler: RuleCompiler; compiling: RuleCompiling };
};

type Compiled<T> = { output: T; compiled: CompiledRule };

function described(
  entry: Located<{ id?: string; title?: string; desc?: string }>,
  name: string,
  slug: (text: string) => string,
) {
  const id = entry.id ?? slug(name).slice(0, 63);
  const shown = entry.title ?? name;
  return {
    id,
    name: shown,
    compiled: {
      id,
      name: shown,
      description: entry.desc ?? null,
      tags: [],
      source: { file: entry.file, line: entry.line },
    } satisfies CompiledRule,
  };
}

/** Each entry that is on, or nothing when its file asks for too old an engine. */
function enabledEntries<T extends Located<{ enabled?: boolean }>>(
  entries: ReadonlyMap<string, T>,
  kind: string,
  { levels, collector }: Compiling,
) {
  return [...entries].filter(([name, entry]) => {
    if (entry.enabled === false) return false;
    if ((levels?.get(entry.file) ?? 0) >= COORDINATION_ENGINE_LEVEL)
      return true;
    collector.error(
      entry,
      `${kind} "${name}" needs required_engine_version: ${COORDINATION_ENGINE_LEVEL} in this file, so older engines refuse it.`,
    );
    return false;
  });
}

function compileRunLimit(
  name: string,
  entry: RunLimitEntry,
  compiling: Compiling,
): Compiled<RunLimit> | null {
  const fail = (paths: (string | number)[][], message: string) => {
    compiling.collector.error(
      pick(entry, paths),
      `Run limit "${name}": ${message}`,
    );
    return null;
  };
  const max = entry.max_active_runs;
  if (max === undefined) return fail([], "needs max_active_runs.");
  if (!Number.isInteger(max) || max < 1 || max > MAX_ACTIVE_RUNS)
    return fail(
      [["max_active_runs"]],
      `max_active_runs is a whole number from 1 to ${MAX_ACTIVE_RUNS}.`,
    );
  const across = entry.across ?? "project";
  const problem =
    unreachableProblem(entry, compiling) ??
    machineProblem(entry, compiling) ??
    waitProblem(entry, compiling) ??
    partitionProblem(entry, compiling);
  if (problem) return fail(...problem);
  const calls = callsOf(name, entry, compiling);
  if (calls && "problem" in calls) return fail(...calls.problem);
  const { id, name: shown, compiled } = described(entry, name, compiling.slug);
  const output = {
    id,
    name: shown,
    max,
    across,
    ...optionsOf(entry),
    ...(calls ? { calls: calls.matches } : {}),
  };
  const parsed = runLimit.safeParse(output);
  if (!parsed.success)
    return fail([["id"]], "its id is lowercase letters, digits, _ and -.");
  return { output: parsed.data, compiled };
}

/** A limit's options as the document carries them: defaults left out, so a limit without them compiles as before. */
function optionsOf(entry: RunLimitEntry) {
  const implied = limitCount({ per: entry.per });
  return {
    ...(entry.per ? { per: entry.per } : {}),
    ...(entry.count && entry.count !== implied ? { count: entry.count } : {}),
    ...(entry.missing === "deny" ? { missing: "deny" as const } : {}),
    ...(entry.mode === "warn" ? { mode: "warn" as const } : {}),
    ...(entry.unreachable === "allow" ? { unreachable: "allow" as const } : {}),
    ...(entry.wait !== undefined ? { wait: entry.wait } : {}),
  };
}

/** `unreachable` is new in engine level 11, so an older engine must refuse its file. */
function unreachableProblem(
  entry: RunLimitEntry,
  { levels }: Compiling,
): [(string | number)[][], string] | null {
  if (
    entry.unreachable === undefined ||
    (levels?.get(entry.file) ?? 0) >= UNREACHABLE_ENGINE_LEVEL
  )
    return null;
  return [
    [["unreachable"]],
    `unreachable needs required_engine_version: ${UNREACHABLE_ENGINE_LEVEL} in this file, so older engines refuse it.`,
  ];
}

/** Where and why a limit's `per`, `count` or `missing` can't compile, or null. */
function partitionProblem(
  entry: RunLimitEntry,
  { keys, briefs }: Compiling,
): [(string | number)[][], string] | null {
  if (!entry.per)
    return entry.missing
      ? [
          [["missing"]],
          "missing is for a limit with per, which names what has a value.",
        ]
      : null;
  if (!LIMIT_PER.test(entry.per))
    return [
      [["per"]],
      "per is key.<name>, a declared key, or brief.<field>, a field of the dispatch's brief.",
    ];
  const per = limitPer(entry)!;
  if (per.key !== undefined)
    return Object.hasOwn(keys, per.key)
      ? null
      : [
          [["per"]],
          `per: key.${per.key} names no declared key; declare it under keys: in nodrail.yaml.`,
        ];
  if (entry.count && entry.count !== "dispatches")
    return [
      [["count"]],
      "a limit per brief field counts dispatches: a brief is only ever a dispatch's.",
    ];
  const problem = briefFieldProblem(per.brief, briefs, {
    missing: entry.missing ?? "skip",
    what: "per brief field",
  });
  return problem ? [[["per"]], problem] : null;
}

function compilePathLock(
  name: string,
  entry: PathLockEntry,
  compiling: Compiling,
): Compiled<PathLock> | null {
  const fail = (paths: (string | number)[][], message: string) => {
    compiling.collector.error(
      pick(entry, paths),
      `Path lock "${name}": ${message}`,
    );
    return null;
  };
  const globs = entry.exclusive_paths;
  if (!globs?.length)
    return fail([], "needs exclusive_paths, a list of globs.");
  if (globs.length > MAX_LOCK_GLOBS)
    return fail(
      [["exclusive_paths"]],
      `exclusive_paths has ${MAX_LOCK_GLOBS} globs at most.`,
    );
  const { id, name: shown, compiled } = described(entry, name, compiling.slug);
  const parsed = pathLock.safeParse({ id, name: shown, globs });
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    const at =
      issue?.path[0] === "globs"
        ? ["exclusive_paths", issue.path[1] ?? 0]
        : ["id"];
    return fail(
      [at as (string | number)[]],
      at[0] === "id"
        ? "its id is lowercase letters, digits, _ and -."
        : "each glob is repository-relative, such as apps/web/src/server/db/migrations/**, with no leading /, no \\ and no . or .. folder.",
    );
  }
  return { output: parsed.data, compiled };
}

/** An entry whose id is new; a used one is reported where it is set. */
function unique<T extends { id: string }>(
  { kind, name, entry }: { kind: string; name: string; entry: Located<object> },
  item: Compiled<T> | null,
  { taken, collector }: Compiling,
) {
  if (!item) return [];
  if (taken.has(item.output.id)) {
    collector.error(
      pick(entry, [["id"]]),
      `${kind} "${name}": id ${item.output.id} is already used by a rule, gate, budget, run limit or path lock.`,
    );
    return [];
  }
  taken.add(item.output.id);
  return [item];
}

/** Run limits and path locks as the document carries them. */
export function compileCoordination(compiling: Compiling) {
  const runLimits = enabledEntries(
    compiling.runLimits,
    "Run limit",
    compiling,
  ).flatMap(([name, entry]) =>
    unique(
      { kind: "Run limit", name, entry },
      compileRunLimit(name, entry, compiling),
      compiling,
    ),
  );
  const pathLocks = enabledEntries(
    compiling.pathLocks,
    "Path lock",
    compiling,
  ).flatMap(([name, entry]) =>
    unique(
      { kind: "Path lock", name, entry },
      compilePathLock(name, entry, compiling),
      compiling,
    ),
  );
  return { runLimits, pathLocks };
}

/** Run limits and path locks of what was read, with ids not yet used. */
export const coordinationOf = (
  {
    state,
    contracts,
  }: {
    state: Pick<State, "runLimits" | "pathLocks" | "levels">;
    /** Compiled contracts: the briefs and keys limits read. */
    contracts?: {
      briefs: Readonly<Record<string, BriefContract>>;
      keys?: Readonly<KeyDeclarations>;
    } | null;
  },
  shared: {
    collector: Collector;
    slug: (text: string) => string;
    rules?: Compiling["rules"];
  },
  used: Record<string, { compiled: { id: string } }[]>,
) =>
  compileCoordination({
    runLimits: state.runLimits ?? new Map(),
    pathLocks: state.pathLocks ?? new Map(),
    levels: state.levels,
    ...shared,
    briefs: contracts?.briefs ?? {},
    keys: contracts?.keys ?? {},
    taken: new Set(
      Object.values(used).flatMap((items) =>
        items.map((item) => item.compiled.id),
      ),
    ),
  });
