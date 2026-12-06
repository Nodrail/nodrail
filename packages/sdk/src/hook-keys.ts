// What a call records of its run's declared keys, in the run's lock: before
// it is judged, what the environment or the branch gives; after, what a
// dispatch's validated brief gives, when the dispatch goes ahead. And where
// they go: only keys declared `share: cloud` ever leave the machine.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { briefValueAt, groupFieldIn } from "./brief-group-field.ts";
import {
  extractKey,
  keySourceOf,
  keyValueOf,
  matchesPattern,
  sharedKeys,
  sourceRank,
  type ExtractedKey,
  type KeyDeclaration,
  type KeyDeclarations,
  type KeyInputs,
  type KeySourceKind,
  type KeyValues,
} from "./keys.ts";
import { readRun, record, runFile } from "./ledger.ts";
import { hasContracts, keysOf, type PolicyDocument } from "./policies.ts";
import { ignoredKey, pinKey, pinnedKey, pinnedKeys } from "./run-keys.ts";
import { currentBranch, ledgerDirectory, type Environment } from "./run-key.ts";
import type { RunEvent } from "./runs.ts";

export type KeyPlace = {
  directory: string;
  run: string;
  cwd: string;
  env: Environment;
};

/** The run's events with what was recorded, and what the hook says of it. */
type Recorded = { events: RunEvent[]; notes: string };

/** A dispatch's validated brief: the agent it starts, and its value. */
export type DispatchBrief = { agent: string; value: unknown };

/**
 * Marks kept next to a run's file, so a hook doesn't ask again what an
 * earlier one found: that the branch, read with the key's expressions,
 * gives it no value (`no-branch-<key>`, holding their digest), and that an
 * environment variable was already said not to be a value for it
 * (`bad-env-<key>`). A mark outlives neither its run's file (a new run with
 * the same key starts clean) nor, for the branch, the expressions it was
 * read with. Marks are named by the key's name, never by a value.
 */
type Marked = Pick<KeyPlace, "directory" | "run">;
const markFile = (place: Marked, mark: string) =>
  `${runFile(place.directory, place.run)}.${mark}`;

function marked(place: Marked, mark: string, content: string) {
  const file = markFile(place, mark);
  if (!existsSync(file)) return false;
  if (!existsSync(runFile(place.directory, place.run))) {
    rmSync(file, { force: true });
    return false;
  }
  try {
    return readFileSync(file, "utf8") === content;
  } catch {
    return false;
  }
}

function setMark(place: Marked, mark: string, content: string) {
  try {
    writeFileSync(markFile(place, mark), content);
  } catch {
    // Unmarked, the next call only asks again.
  }
}

const kindsOf = (declaration: KeyDeclaration) =>
  new Set(
    declaration.from.flatMap((text) => {
      const source = keySourceOf(text);
      return "problem" in source ? [] : [source.kind];
    }),
  );

/** What a `no-branch-<key>` mark holds: the key's branch sources and pattern. */
const branchMark = (declaration: KeyDeclaration) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        declaration.from.filter((text) => text.startsWith("branch:")),
        declaration.pattern ?? null,
      ]),
    )
    .digest("hex")
    .slice(0, 32);

/**
 * The environment variables a key reads that are set and give no value
 * for it, each said once per run.
 */
function badEnvironment(
  place: KeyPlace,
  name: string,
  declaration: KeyDeclaration,
) {
  const bad = declaration.from.flatMap((text) => {
    const source = keySourceOf(text);
    if ("problem" in source || source.kind !== "env") return [];
    const raw = place.env[source.name]?.trim();
    if (!raw) return [];
    const value = keyValueOf(raw);
    return value && matchesPattern(value, declaration.pattern)
      ? []
      : [source.name];
  });
  if (!bad.length || marked(place, `bad-env-${name}`, "1")) return "";
  setMark(place, `bad-env-${name}`, "1");
  return bad
    .map(
      (variable) =>
        `Nodrail: ${variable} isn't a value for key ${name} (a letter or digit, then letters, digits and _ . : # @ + -, at most 128 characters${declaration.pattern ? `, matching ${declaration.pattern}` : ""}), so it is ignored.\n`,
    )
    .join("");
}

/** The branch, read lazily, and remembered when it gave a key nothing. */
function branchReader(place: KeyPlace) {
  let read = false;
  let branch: string | null = null;
  return {
    branch: () => {
      if (!read) {
        branch = currentBranch(place.cwd) || null;
        read = true;
      }
      return branch;
    },
    get read() {
      return read;
    },
    get onBranch() {
      return read && branch !== null;
    },
  };
}

/**
 * One key's value as a call finds it before it is judged: from the sources
 * it can read now, the environment and the branch. Once a value is pinned,
 * only sources ranked before the pin's are tried; the branch is read only
 * while the run may still take its value, and never again once it gave
 * none, until its expressions change. `quiet` sets no mark.
 */
type Declared = { name: string; declaration: KeyDeclaration };

function foundBeforeCall(
  place: KeyPlace,
  events: readonly RunEvent[],
  { name, declaration }: Declared,
  { quiet = false }: { quiet?: boolean } = {},
): ExtractedKey | null {
  const pinned = pinnedKey(events, name);
  const rank = pinned ? sourceRank(declaration, pinned.source) : Infinity;
  const stronger: KeyDeclaration = {
    ...declaration,
    from: declaration.from.slice(0, Math.min(rank, declaration.from.length)),
  };
  if (!stronger.from.length) return null;
  const mark = branchMark(declaration);
  const skipBranch = marked(place, `no-branch-${name}`, mark);
  const reader = branchReader(place);
  const only: KeySourceKind[] = skipBranch ? ["env"] : ["env", "branch"];
  const found = extractKey(
    stronger,
    { env: place.env, branch: reader.branch },
    { only },
  );
  // Only a branch read that gave none: no branch at all (a detached HEAD,
  // a rebase, git failing) may give one later.
  if (
    !found &&
    !quiet &&
    !skipBranch &&
    reader.onBranch &&
    kindsOf(declaration).has("branch")
  )
    setMark(place, `no-branch-${name}`, mark);
  return found;
}

/**
 * A pinned key's value as the environment gives it now, from the pin's own
 * source or a later one: a value that differs is recorded as ignored and
 * said. The branch isn't read again for it: a session that switches branch
 * keeps its run, quietly, and git stays off the hook's path.
 */
function changedSincePin(
  place: KeyPlace,
  events: readonly RunEvent[],
  { name, declaration }: Declared,
): ExtractedKey | null {
  const pinned = pinnedKey(events, name);
  if (!pinned) return null;
  const from = declaration.from.slice(sourceRank(declaration, pinned.source));
  if (!from.length) return null;
  return extractKey(
    { ...declaration, from },
    { env: place.env, branch: () => null },
    { only: ["env"] },
  );
}

function pinAll(
  place: KeyPlace,
  events: RunEvent[],
  keys: Readonly<KeyDeclarations>,
  {
    find,
    at,
  }: {
    find: (name: string, declaration: KeyDeclaration) => ExtractedKey | null;
    at: string;
  },
): Recorded {
  let current = events;
  let notes = "";
  for (const [name, declaration] of Object.entries(keys)) {
    const entry = pinKey(
      current,
      { name, declaration },
      find(name, declaration),
      at,
    );
    if (!entry) continue;
    const was = pinnedKey(current, name);
    record(place.directory, place.run, entry);
    current = [...current, entry];
    if (entry.ignored && was) notes += ignoredKey(entry, was);
  }
  return { events: current, notes };
}

/**
 * Before a call is judged: each declared key's value from the environment
 * or the branch, pinned. Throws when it can't be recorded.
 */
export function keysBeforeCall(
  place: KeyPlace,
  events: RunEvent[],
  options: { document: PolicyDocument; now: Date },
): Recorded {
  const keys = keysOf(options.document);
  if (!Object.keys(keys).length) return { events, notes: "" };
  let warnings = "";
  for (const [name, declaration] of Object.entries(keys))
    warnings += badEnvironment(place, name, declaration);
  const done = pinAll(place, events, keys, {
    find: (name, declaration) =>
      foundBeforeCall(place, events, { name, declaration }) ??
      changedSincePin(place, events, { name, declaration }),
    at: options.now.toISOString(),
  });
  return { ...done, notes: warnings + done.notes };
}

/**
 * A brief field's value for a key, when the started agent's brief declares
 * it as a reported, unclassified scalar, as compile checked: the same
 * check a limit per brief field makes. A number is read as its digits.
 */
export function briefReader(
  document: PolicyDocument,
  brief: DispatchBrief | undefined,
): KeyInputs["brief"] {
  if (!brief || !hasContracts(document)) return undefined;
  const contract = document.briefs?.[brief.agent];
  if (!contract) return undefined;
  return (field) => {
    if (groupFieldIn(contract, field) !== "scalar") return undefined;
    const value = briefValueAt(brief.value, field.split("."));
    return typeof value === "number" && Number.isFinite(value)
      ? String(value)
      : value;
  };
}

/**
 * After a dispatch that goes ahead: each key with a `brief:` source read
 * again with the brief, in the key's own order. Throws when it can't be
 * recorded.
 */
export function keysOfDispatch(
  place: KeyPlace,
  events: RunEvent[],
  brief: DispatchBrief | undefined,
  options: { document: PolicyDocument; now: Date },
): Recorded {
  const reader = briefReader(options.document, brief);
  if (!reader) return { events, notes: "" };
  const keys = Object.fromEntries(
    Object.entries(keysOf(options.document)).filter(([, declaration]) =>
      kindsOf(declaration).has("brief"),
    ),
  );
  let notes = "";
  const done = pinAll(place, events, keys, {
    find: (name, declaration) => {
      const found = extractKey(declaration, {
        env: place.env,
        brief: reader,
        branch: () => currentBranch(place.cwd) || null,
      });
      if (found) return found;
      // A brief that gives the field, but no value for the key, is said.
      const given = declaration.from.some((text) => {
        const source = keySourceOf(text);
        if ("problem" in source || source.kind !== "brief") return false;
        const raw = reader(source.field);
        return raw !== undefined && raw !== null && raw !== "";
      });
      if (given)
        notes += `Nodrail: the brief's value for key ${name} isn't one it can have, so it is ignored.\n`;
      return null;
    },
    at: options.now.toISOString(),
  });
  return { ...done, notes: notes + done.notes };
}

/** The run's pinned values whose keys may leave the machine. */
export const reportedKeys = (
  events: readonly RunEvent[],
  document: PolicyDocument | undefined,
): KeyValues =>
  document ? sharedKeys(pinnedKeys(events), keysOf(document)) : {};

/**
 * Each declared key's value for a call's run now, as the call will find it
 * pinned: the ledger's, unless a stronger source the call can read now
 * gives another; else what the environment or the branch gives, unless an
 * earlier call found the branch gives none. Never records anything.
 */
export function currentKeys(
  cwd: string,
  run: string,
  env: Environment,
  keys: Readonly<KeyDeclarations>,
): KeyValues {
  if (!Object.keys(keys).length) return {};
  const directory = ledgerDirectory(cwd, env);
  let events: RunEvent[] = [];
  try {
    events = readRun(directory, run);
  } catch {
    // Unreadable here; the run's own call refuses it with the reason.
  }
  const place = { directory, run, cwd, env };
  const found: KeyValues = {};
  for (const [name, declaration] of Object.entries(keys)) {
    const now = foundBeforeCall(
      place,
      events,
      { name, declaration },
      { quiet: true },
    );
    const pinned = pinnedKey(events, name);
    const value = now?.value ?? pinned?.value;
    if (value) found[name] = value;
  }
  return found;
}
