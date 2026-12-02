// The receipts the local run ledger kept, newest first, for `nodrail runs
// receipts` and the MCP `list_receipts` tool. Read from this machine only,
// so it works with no connection, and it shows what stays here: a fixed
// receipt's `reason` and `lesson`, and a declared receipt's whole value.
import { agentName } from "./names.ts";
import type { RunEvent } from "./runs.ts";

type Finished = Extract<RunEvent, { type: "step.finished" }>;

export type ReceiptFilters = {
  /** The agent, as any spelling of its name. */
  agent?: string;
  /** A verdict, or `none` for steps that ended without one. */
  verdict?: string;
  /** Only receipts at or after this time. */
  since?: Date;
  /** At most this many, newest first. */
  limit?: number;
};

export type ListedReceipt = {
  run: string;
  step: string;
  agent: string;
  at: string;
  verdict: string | null;
  /** A fixed receipt's categories; a declared one's count, or null. */
  findings: string[] | number | null;
  usage: { tokens?: number; usd?: number };
  /** A declared receipt's reading; null for a fixed receipt. */
  state: "valid" | "invalid" | "missing" | null;
  /** The declared receipt's name; null for a fixed receipt. */
  contract: string | null;
  /** Why a declared receipt was refused, by path and code. */
  issues: string[];
  /** A fixed receipt's notes, in the agent's words. */
  reason: string | null;
  lesson: string | null;
  /** A declared receipt's value, as the agent wrote it. */
  value: Record<string, unknown> | null;
};

export const DEFAULT_RECEIPTS = 50;
export const MAX_RECEIPTS = 1000;

const UNITS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** The longest span back `--since` takes, as the control plane's list does. */
export const MAX_SINCE_DAYS = 366;

/**
 * `--since`: a span back from now (`30m`, `24h`, `7d`; three digits at
 * most, a year and a day in all, as GET /runs/receipts takes it) or a date
 * (`2026-11-01`, or a full ISO time). Throws on anything else.
 */
export function parseSince(text: string, now: Date = new Date()): Date {
  const span = /^(\d{1,3})([mhd])$/.exec(text);
  if (span) {
    const ms = Number(span[1]) * UNITS[span[2] as keyof typeof UNITS];
    if (ms > MAX_SINCE_DAYS * UNITS.d)
      throw new Error(`"${text}" is more than ${MAX_SINCE_DAYS} days back`);
    return new Date(now.getTime() - ms);
  }
  const at = /^\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:\d{2}))?$/.test(text)
    ? Date.parse(text)
    : Number.NaN;
  if (Number.isNaN(at))
    throw new Error(
      `"${text}" isn't a time: give a span such as 30m, 24h or 7d, or a date such as 2026-11-01`,
    );
  return new Date(at);
}

function listed(run: string, event: Finished): ListedReceipt {
  const { receipt } = event;
  return {
    run,
    step: event.step,
    agent: event.agent,
    at: event.at,
    verdict: event.verdict,
    findings: receipt ? receipt.findings : event.findings,
    usage: event.usage,
    state: receipt?.state ?? null,
    contract: receipt?.name ?? null,
    issues: (receipt?.issues ?? []).map(({ path, code }) => `${path}: ${code}`),
    reason: event.reason ?? null,
    lesson: event.lesson ?? null,
    value: receipt?.value ?? null,
  };
}

const matches = (event: Finished, filters: ReceiptFilters) =>
  (filters.agent === undefined || event.agent === agentName(filters.agent)) &&
  (filters.verdict === undefined ||
    (event.verdict ?? "none") === filters.verdict) &&
  (filters.since === undefined ||
    Date.parse(event.at) >= filters.since.getTime());

/**
 * Each finished step's receipt in these runs that the filters keep, newest
 * first, whatever order the ledger holds them in.
 */
export function listReceipts(
  runs: { run: string; events: RunEvent[] }[],
  filters: ReceiptFilters = {},
): ListedReceipt[] {
  const limit = Math.min(filters.limit ?? DEFAULT_RECEIPTS, MAX_RECEIPTS);
  const found: ListedReceipt[] = [];
  for (const { run, events } of runs)
    for (const event of events)
      if (event.type === "step.finished" && matches(event, filters))
        found.push(listed(run, event));
  found.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return found.slice(0, limit);
}
