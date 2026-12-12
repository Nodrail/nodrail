import {
  checkChanges,
  compilePolicies,
  type DeclaredCheck,
  isRemote,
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
  remotes?: Record<string, string>;
  /** The `subject: none` checks as last locked, when the lock records any. */
  checks?: Record<string, DeclaredCheck>;
  /** The lock compared with, when it records none: an older one never does. */
  noChecks?: string;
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
          remotes: committedRemotes(root),
          ...checksIn(last.lock, `the last committed ${LOCK_FILE}`),
        }
      : { text: "", source: last.source, remotes: {} };
  const checks = onDisk ? checksIn(onDisk, `${LOCK_FILE} on disk`) : {};
  if (!onDisk?.effective)
    return {
      text: "",
      source: "nothing yet: no policy was in effect",
      ...checks,
    };
  return sha256(onDisk.baseline) === onDisk.effective.sha256
    ? {
        text: onDisk.baseline,
        source: `${LOCK_FILE} on disk (not a git repository)`,
        ...checks,
      }
    : {
        text: "",
        source: `nothing: ${LOCK_FILE} on disk doesn't hold its own review`,
      };
}

/** The checks a lock records, or that it records none. */
export const checksIn = ({ checks }: Lock, where: string) =>
  checks === undefined ? { noChecks: where } : { checks };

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

/** nodrail.yaml as last committed, or null. */
function committedManifest(root: string) {
  const committed = git(root, ["show", `HEAD:./${MANIFEST_FILE}`]);
  return committed.status === 0 ? committed.stdout : null;
}

/** The remote servers the last committed nodrail.yaml declared, by connection. */
function committedRemotes(root: string): Record<string, string> {
  const committed = committedManifest(root);
  if (committed === null) return {};
  let connections: unknown;
  try {
    connections = (parse(committed) as { connections?: unknown })?.connections;
  } catch {
    return {};
  }
  if (typeof connections !== "object" || connections === null) return {};
  return Object.fromEntries(
    Object.entries(connections).flatMap(([name, spec]) => {
      const url = (spec as { url?: unknown } | null)?.url;
      return typeof url === "string" ? [[name, url]] : [];
    }),
  );
}

/**
 * Each remote server agents may now reach that they couldn't at the last
 * review, or reach at another URL: a permission change, as a rule that
 * allows more is. Without a baseline, every one is new.
 */
function remoteChanges(baseline: Baseline, plan: ProjectPlan) {
  const before = baseline.remotes ?? {};
  return plan.resolution.setup.connections.flatMap(({ name, spec }) => {
    if (!isRemote(spec) || before[name] === spec.url) return [];
    const operations = Object.keys(spec.operations).join(", ");
    return before[name] === undefined
      ? [
          `+ connection ${name}: agents may call the remote server ${spec.url} (${operations})`,
        ]
      : [
          `~ connection ${name}: the remote server is now ${spec.url}, was ${before[name]} (${operations})`,
        ];
  });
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

/** Whether the project differs from what was last reviewed. */
export const changedSince = (baseline: Baseline, plan: ProjectPlan) =>
  plan.effective !== null &&
  (plan.effective.text !== baseline.text ||
    checkChanges(baseline.checks ?? {}, plan.checks).length > 0);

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
  const checks = checkChanges(baseline.checks ?? {}, plan.checks);
  if (checks.length > 0 && baseline.noChecks !== undefined)
    lines.push(
      `Checks: nothing to compare with, as ${baseline.noChecks} records none (an older nodrail never does), so each is shown as added.`,
    );
  if (plan.effective) {
    const before = reviewed(baseline);
    const changes = [
      ...permissionChanges(before, plan.effective.document),
      ...checks,
    ];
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
    if (checks.length > 0)
      lines.push(
        `Checks, compared with ${baseline.source}:`,
        ...indent(renderPermissionChanges(checks)),
      );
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
