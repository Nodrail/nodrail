// `nodrail runs audit`: what enforcement would have denied while the hook
// only watched (`connect.enforce: watch`), read from this machine's run
// ledger, grouped by the rule, gate, budget or guard that would have denied.
import { ledgerDirectory, readRuns } from "@nodrail/sdk/ledger";
import type { Command } from "../context.ts";
import { table } from "../format.ts";
import { UsageError } from "../io.ts";

export const AUDIT_USAGE =
  "Usage: nodrail runs audit [--since <24h|7d|30d>] [--json]";

const WINDOWS = { "24h": 1, "7d": 7, "30d": 30 } as const;
type Window = keyof typeof WINDOWS;

export function auditWindow(since: string | undefined): Window {
  const window = since ?? "7d";
  if (!Object.hasOwn(WINDOWS, window))
    throw new UsageError(`--since takes 24h, 7d or 30d. ${AUDIT_USAGE}`);
  return window as Window;
}

export type AuditGroup = {
  /** The rule, gate, budget or guard id; null when no rule matched. */
  rule: string | null;
  reason: string;
  calls: number;
  agents: string[];
  /** `tool operation`, as the ledger names each call. */
  operations: string[];
  first: string;
  last: string;
};

export type Audit = {
  source: "local";
  since: Window;
  /** Calls that would have been denied in the window. */
  total: number;
  /** Runs in the window that recorded any call at all. */
  runs: number;
  groups: AuditGroup[];
  notes: string[];
};

type Runs = ReturnType<typeof readRuns>;

/** The watched calls of `runs` at or after `now - window`, grouped. */
export function auditOf(runs: Runs, since: Window, now: Date): Audit {
  const after = now.getTime() - WINDOWS[since] * 24 * 60 * 60 * 1000;
  const groups = new Map<string, AuditGroup>();
  let total = 0;
  let active = 0;
  for (const { events } of runs) {
    let counted = false;
    for (const event of events) {
      if (Date.parse(event.at) < after) continue;
      if (event.type === "action" && !counted) {
        counted = true;
        active += 1;
      }
      if (event.type !== "run.watched") continue;
      total += 1;
      const id = `${event.rule ?? ""}\u0000${event.reason}`;
      const group = groups.get(id) ?? {
        rule: event.rule,
        reason: event.reason,
        calls: 0,
        agents: [],
        operations: [],
        first: event.at,
        last: event.at,
      };
      group.calls += 1;
      const operation = `${event.tool} ${event.operation}`;
      if (!group.agents.includes(event.agent)) group.agents.push(event.agent);
      if (!group.operations.includes(operation))
        group.operations.push(operation);
      if (event.at < group.first) group.first = event.at;
      if (event.at > group.last) group.last = event.at;
      groups.set(id, group);
    }
  }
  return {
    source: "local",
    since,
    total,
    runs: active,
    groups: [...groups.values()].sort(
      (a, b) => b.calls - a.calls || (a.rule ?? "").localeCompare(b.rule ?? ""),
    ),
    notes: [],
  };
}

/** The audit of the run ledger in `cwd`, files it can't read said and left out. */
export function localAudit(
  cwd: string,
  env: Record<string, string | undefined>,
  since: Window,
  now = new Date(),
): Audit {
  const notes: string[] = [];
  const runs = readRuns(ledgerDirectory(cwd, env), (file, why) =>
    notes.push(`Skipped ${file}: ${why}`),
  );
  const audit = auditOf(runs, since, now);
  return { ...audit, notes };
}

const list = (items: string[], max = 3) =>
  items.length > max
    ? `${items.slice(0, max).join(", ")} +${items.length - max}`
    : items.join(", ");

export function auditText(audit: Audit) {
  const lines = [
    `${audit.source} · last ${audit.since} · ${audit.total} call${audit.total === 1 ? "" : "s"} would have been denied`,
  ];
  if (audit.groups.length)
    lines.push(
      table([
        ["RULE", "REASON", "CALLS", "AGENTS", "OPERATIONS"],
        ...audit.groups.map((group) => [
          group.rule ?? "(no rule matched)",
          group.reason,
          String(group.calls),
          list(group.agents),
          list(group.operations),
        ]),
      ]),
    );
  else if (audit.runs === 0)
    lines.push(
      "No calls recorded in this window. Audit mode records only where the hook watches: connect: { decide: local, enforce: watch } in nodrail.yaml, then nodrail apply.",
    );
  else lines.push("Nothing would have been denied.");
  lines.push(...audit.notes);
  return lines.join("\n");
}

export async function runsAudit(command: Command) {
  const audit = localAudit(
    command.io.cwd,
    command.io.env,
    auditWindow(command.values.since),
  );
  command.print(audit, () => auditText(audit));
}
