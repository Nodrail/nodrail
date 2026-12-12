import {
  compilePolicies,
  permissionChanges,
  renderPermissionChanges,
  unreachableAllowed,
  type ModuleUse,
} from "@nodrail/sdk/yaml";
import { spawnSync } from "node:child_process";
import type { ContractsBaseline } from "../contracts/changes.ts";
import { lineDiff } from "../diff.ts";
import { parse } from "yaml";
import {
  LOCK_FILE,
  MANIFEST_FILE,
  readLock,
  sha256,
  type Lock,
} from "./lockfile.ts";
import type { ProjectPlan } from "./project.ts";

const indent = (text: string) =>
  text
    .replace(/\n$/, "")
    .split("\n")
    .map((line) => `  ${line}`);

/**
 * The policy a change is compared with, and where it came from; with the
 * remote servers it reached then, by connection, when that is known.
 */
export type Baseline = {
  text: string;
  source: string;
  remotes?: Record<string, Remote>;
};

const git = (root: string, args: string[]) =>
  spawnSync("git", args, { cwd: root, encoding: "utf8" });

/**
 * What the change is compared with. In a git repository, the lock as last
 * committed: an agent that can edit the working tree can't make a weakening
 * look like no change. Elsewhere, the lock on disk, only if it is whole.
 */
export function reviewBaseline(root: string, onDisk: Lock | null): Baseline {
  const last = committedLock(root);
  if (last !== null)
    return "lock" in last
      ? {
          text: last.lock.baseline,
          source: last.source,
          remotes: lockedRemotes(root, last.lock),
        }
      : { text: "", source: last.source, remotes: {} };
  if (!onDisk?.effective)
    return { text: "", source: "nothing yet: no policy was in effect" };
  return sha256(onDisk.baseline) === onDisk.effective.sha256
    ? {
        text: onDisk.baseline,
        source: `${LOCK_FILE} on disk (not a git repository)`,
      }
    : {
        text: "",
        source: `nothing: ${LOCK_FILE} on disk doesn't hold its own review`,
      };
}

/**
 * The lock as last committed, or why there is none to compare with; null
 * outside a git repository.
 */
function committedLock(
  root: string,
): { lock: Lock; source: string } | { source: string } | null {
  const committed = git(root, ["show", `HEAD:./${LOCK_FILE}`]);
  if (committed.status === 0) {
    const lock = readLock(committed.stdout);
    return typeof lock === "string"
      ? { source: `nothing: the committed ${LOCK_FILE} can't be read` }
      : { lock, source: `the last committed ${LOCK_FILE}` };
  }
  if (git(root, ["rev-parse", "--is-inside-work-tree"]).status === 0)
    return { source: `nothing yet: ${LOCK_FILE} isn't committed` };
  return null;
}

/**
 * The contracts (preview) a change is compared with, chosen as the policy's
 * baseline is: the lock as last committed, else the lock on disk.
 */
export function contractsReview(
  root: string,
  onDisk: Lock | null,
): { baseline: ContractsBaseline | null; source: string } {
  const last = committedLock(root);
  if (last !== null)
    return {
      baseline: "lock" in last ? (last.lock.contractsBaseline ?? null) : null,
      source: last.source,
    };
  return onDisk
    ? {
        baseline: onDisk.contractsBaseline ?? null,
        source: `${LOCK_FILE} on disk (not a git repository)`,
      }
    : { baseline: null, source: "nothing yet: no lock" };
}

/** What a review compares of a remote server: where, what is sent, and what is called. */
type Remote = {
  url: string;
  /** Whether the host connects and signs in itself (`sign_in: host`). */
  hostRun: boolean;
  /** Each header sent, by name: the secret it is read from, or its plain value. */
  headers: Record<string, string>;
  operations: string[];
};

/**
 * The remote servers of the nodrail.yaml the committed lock was made from,
 * by connection. That is the manifest the lock names by its digest: the one
 * at HEAD, or, when nodrail.yaml was committed again since without a new
 * lock, the one committed with the lock. Found in neither, nothing is taken
 * as reviewed, so every remote server shows as new.
 */
function lockedRemotes(root: string, lock: Lock): Record<string, Remote> {
  const at = (revision: string) => {
    const shown = git(root, ["show", `${revision}:./${MANIFEST_FILE}`]);
    if (shown.status !== 0) return null;
    // Git may keep the line ends of a file locked with Windows' own.
    const digests = [shown.stdout, shown.stdout.replace(/\r?\n/g, "\r\n")];
    return digests.some((text) => sha256(text) === lock.manifest.sha256)
      ? shown.stdout
      : null;
  };
  const withLock = () =>
    git(root, ["log", "-1", "--format=%H", "--", LOCK_FILE]).stdout.trim();
  const text = at("HEAD") ?? at(withLock() || "HEAD");
  if (text === null) return {};
  let connections: unknown;
  try {
    connections = (parse(text) as { connections?: unknown })?.connections;
  } catch {
    return {};
  }
  return remotesOf(Object.entries(record(connections)));
}

const record = (value: unknown) =>
  typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};

/** The remote ones of these connections, whichever way they were read. */
const remotesOf = (connections: [string, unknown][]): Record<string, Remote> =>
  Object.fromEntries(
    connections.flatMap(([name, value]) => {
      const spec = record(value);
      if (typeof spec.url !== "string") return [];
      const sent = {
        ...record(spec.headers),
        ...(spec.bearer ? { "a bearer token": spec.bearer } : {}),
      };
      const remote: Remote = {
        url: spec.url,
        hostRun: spec.sign_in === "host",
        headers: Object.fromEntries(
          Object.entries(sent).map(([header, from]) => [
            header,
            JSON.stringify(from),
          ]),
        ),
        operations: Object.keys(record(spec.operations)).sort(),
      };
      return [[name, remote]];
    }),
  );

/** A header by name and the secret it is read from; never a plain value. */
const headerText = ([name, from]: [string, string]) => {
  const { fromEnv, fromKeychain } = record(JSON.parse(from)) as {
    fromEnv?: string;
    fromKeychain?: { service?: string };
  };
  const secret = fromEnv ?? fromKeychain?.service;
  return secret ? `${name} (secret ${secret})` : name;
};

const HOST_RUN =
  "the host connects and signs in itself, so Nodrail neither holds it to that URL nor checks its tools";

/**
 * Each change to the remote servers agents may reach since the last review:
 * one added or gone, its URL, who connects to it, the headers sent and the
 * operations agents may call. Each is a permission change, as a rule that
 * allows more is. Without a baseline, every one is new.
 */
function remoteChanges(baseline: Baseline, plan: ProjectPlan) {
  const before = baseline.remotes ?? {};
  const after = remotesOf(
    plan.resolution.setup.connections.map(({ name, spec }) => [name, spec]),
  );
  const gone = Object.entries(before)
    .filter(([name]) => !after[name])
    .map(
      ([name, { url }]) =>
        `- connection ${name}: agents no longer call the remote server ${url}`,
    );
  return [
    ...Object.entries(after).flatMap(([name, now]) =>
      remoteChange(`connection ${name}`, before[name], now),
    ),
    ...gone,
  ];
}

function remoteChange(name: string, was: Remote | undefined, now: Remote) {
  const operations = now.operations.join(", ");
  if (!was)
    return [
      `+ ${name}: agents may call the remote server ${now.url} (${operations})${now.hostRun ? `; ${HOST_RUN}` : ""}`,
    ];
  const added = now.operations.filter((each) => !was.operations.includes(each));
  const removed = was.operations.filter(
    (each) => !now.operations.includes(each),
  );
  const names = new Set([
    ...Object.keys(was.headers),
    ...Object.keys(now.headers),
  ]);
  const headers = [...names].flatMap((header) => {
    const [old, next] = [was.headers[header], now.headers[header]];
    if (old === next) return [];
    if (next === undefined) return [`- ${name}: no longer sends ${header}`];
    return [
      `${old === undefined ? "+" : "~"} ${name}: ${old === undefined ? "sends" : "sends another"} ${headerText([header, next])}`,
    ];
  });
  return [
    ...(was.url === now.url
      ? []
      : [
          `~ ${name}: the remote server is now ${now.url}, was ${was.url} (${operations})`,
        ]),
    ...(was.hostRun === now.hostRun
      ? []
      : [
          `~ ${name}: ${now.hostRun ? `now ${HOST_RUN}` : "Nodrail now connects to it, at that URL alone"}`,
        ]),
    ...headers,
    ...(added.length > 0
      ? [`+ ${name}: agents may also call ${added.join(", ")}`]
      : []),
    ...(removed.length > 0
      ? [`- ${name}: agents may no longer call ${removed.join(", ")}`]
      : []),
  ];
}

/**
 * Run limits and budgets that now go ahead, or no longer go ahead, when the
 * control plane can't answer (`unreachable: allow`): each loosens what the
 * control plane holds while it is cut off.
 */
function unreachableChanges(
  before: Parameters<typeof unreachableAllowed>[0] | null,
  after: Parameters<typeof unreachableAllowed>[0],
) {
  const was = new Set(before ? unreachableAllowed(before) : []);
  const is = new Set(unreachableAllowed(after));
  return [
    ...[...is]
      .filter((id) => !was.has(id))
      .map(
        (id) =>
          `+ ${id}: goes ahead uncounted when the control plane can't answer (unreachable: allow)`,
      ),
    ...[...was]
      .filter((id) => !is.has(id))
      .map((id) => `- ${id}: blocks again when the control plane can't answer`),
  ];
}

/** The document last reviewed, or null before the first one. */
function reviewed(baseline: Baseline) {
  if (!baseline.text) return null;
  const result = compilePolicies([
    { name: "baseline.yaml", text: baseline.text },
  ]);
  return result.ok ? result.document : null;
}

/** A waiting module's own policy files, as they would be added. */
function pendingSources(plan: ProjectPlan, use: ModuleUse) {
  const rules = plan.resolution.inputs.filter(
    (input) =>
      input.kind === "catalog" &&
      input.id === use.id &&
      !/^kind: nodrail\.module\//m.test(input.text),
  );
  return [
    `${use.id}@${use.version}: not in effect until it has ${use.missing.join(", ")}. Its rules:`,
    ...rules.flatMap((input) => [
      `  ${input.path}`,
      ...input.text
        .replace(/\n$/, "")
        .split("\n")
        .map((line) => `    + ${line}`),
    ]),
  ];
}

/**
 * What the change does, for the person about to commit it: who gains or
 * loses which actions since the last review, then the effective policy's
 * lines. A module still waiting for values shows its own files instead,
 * since nothing of it is in effect yet.
 */
export function reviewText(baseline: Baseline, plan: ProjectPlan) {
  const lines: string[] = [];
  if (plan.effective) {
    const before = reviewed(baseline);
    const changes = permissionChanges(before, plan.effective.document);
    lines.push(
      `Permissions, compared with ${baseline.source}:`,
      ...indent(renderPermissionChanges(changes)),
    );
    const unanswered = unreachableChanges(before, plan.effective.document);
    if (unanswered.length > 0)
      lines.push(
        `When the control plane can't answer, compared with ${baseline.source}:`,
        ...indent(unanswered.join("\n")),
      );
    const diff = lineDiff(baseline.text, plan.effective.text);
    if (diff.length > 0)
      lines.push("Effective policy:", ...diff.map((line) => `  ${line}`));
  } else {
    lines.push("Permissions: pending until every module has its values.");
  }
  const remotes = remoteChanges(baseline, plan);
  if (remotes.length > 0)
    lines.push(
      `Remote servers, compared with ${baseline.source}:`,
      ...indent(remotes.join("\n")),
    );
  for (const use of plan.pending) lines.push(...pendingSources(plan, use));
  return lines.join("\n");
}
