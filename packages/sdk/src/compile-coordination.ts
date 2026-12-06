// Reading and compiling `run_limit` and `path_lock` entries (engine level 6).
// What they mean and how they are enforced is in coordination-rules.ts.
import { z } from "zod";
import {
  COORDINATION_ENGINE_LEVEL,
  MAX_ACTIVE_RUNS,
  MAX_LOCK_GLOBS,
  pathLock,
  runLimit,
  runLimitGroupBy,
  runLimitModes,
  runLimitScopes,
  type PathLock,
  type RunLimit,
} from "./coordination-rules.ts";
import { groupFieldIn } from "./brief-group-field.ts";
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
  across: z.enum(runLimitScopes).optional(),
  mode: z.enum(runLimitModes).optional(),
  require_issue: z.boolean().optional(),
  group_by: runLimitGroupBy.optional(),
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
type Compiling = {
  runLimits: ReadonlyMap<string, RunLimitEntry>;
  pathLocks: ReadonlyMap<string, PathLockEntry>;
  levels: ReadonlyMap<string, number> | undefined;
  collector: Collector;
  slug: (text: string) => string;
  /** Ids rules, gates and budgets already use: a decision names one entry. */
  taken: Set<string>;
  /** Declared briefs by agent, which a grouped limit's field must be in. */
  briefs: Readonly<Record<string, BriefContract>>;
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
  if (entry.require_issue && across !== "issue")
    return fail(
      [["require_issue"]],
      "require_issue is for a limit across: issue, which counts runs per issue.",
    );
  const grouping = groupingProblem(entry, across, compiling.briefs);
  if (grouping) return fail(...grouping);
  const { id, name: shown, compiled } = described(entry, name, compiling.slug);
  // Defaults are left out, so a limit without them compiles as before.
  const output = {
    id,
    name: shown,
    max,
    across,
    ...(entry.mode === "warn" ? { mode: "warn" as const } : {}),
    ...(entry.require_issue ? { require_issue: true as const } : {}),
    ...(entry.group_by ? { group_by: entry.group_by } : {}),
  };
  const parsed = runLimit.safeParse(output);
  if (!parsed.success)
    return fail([["id"]], "its id is lowercase letters, digits, _ and -.");
  return { output: parsed.data, compiled };
}

/** Where and why a limit's `group_by` can't compile, or null. */
function groupingProblem(
  entry: RunLimitEntry,
  across: string,
  briefs: Readonly<Record<string, BriefContract>>,
): [(string | number)[][], string] | null {
  if (!entry.group_by) return null;
  if (across === "issue")
    return [
      [["group_by"]],
      "group_by selects a brief field within a project or environment limit.",
    ];
  const problem = groupByProblem(entry.group_by, briefs);
  return problem ? [[["group_by", "brief"], ["group_by"]], problem] : null;
}

/**
 * Why a grouped limit's brief field can't be counted, or null: at least one
 * brief must declare it as a reported, unclassified scalar. A brief without
 * it is a dispatch `missing` decides. With `missing: skip`, a brief that
 * declares the same name otherwise (classified, or not reported) is
 * another agent's own field, and counts as not declaring it; with `deny`
 * it is an error, as its dispatches could never be counted.
 */
function groupByProblem(
  { brief: field, missing }: NonNullable<RunLimitEntry["group_by"]>,
  briefs: Readonly<Record<string, BriefContract>>,
) {
  const declared = Object.entries(briefs).flatMap(([agent, contract]) => {
    const found = groupFieldIn(contract, field);
    return found === "undeclared" ||
      (found === "unreportable" && missing === "skip")
      ? []
      : [{ agent, found }];
  });
  const unusable = declared.find((each) => each.found === "unreportable");
  if (unusable)
    return `group_by.brief ${field} must be a reported (report: true), unclassified scalar, and ${unusable.agent}'s brief declares it otherwise.`;
  if (!declared.length)
    return `group_by.brief ${field} is declared by no agent's brief; declare it in a contracts brief as a reported, unclassified scalar.`;
  return null;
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
    /** Compiled contracts: the briefs a grouped limit's field must be in. */
    contracts?: { briefs: Readonly<Record<string, BriefContract>> } | null;
  },
  shared: { collector: Collector; slug: (text: string) => string },
  used: Record<string, { compiled: { id: string } }[]>,
) =>
  compileCoordination({
    runLimits: state.runLimits ?? new Map(),
    pathLocks: state.pathLocks ?? new Map(),
    levels: state.levels,
    ...shared,
    briefs: contracts?.briefs ?? {},
    taken: new Set(
      Object.values(used).flatMap((items) =>
        items.map((item) => item.compiled.id),
      ),
    ),
  });
