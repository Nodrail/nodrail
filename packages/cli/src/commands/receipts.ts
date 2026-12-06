// `nodrail runs receipts`: the receipts this machine's run ledger kept,
// newest first. Local: no login, no connection, and it shows what stays
// here, a fixed receipt's `reason` and `lesson` and a declared receipt's
// whole value. The MCP `list_receipts` tool reads the same.
import {
  MAX_RECEIPTS,
  ledgerDirectory,
  listReceipts,
  parseSince,
  readRuns,
  type ListedReceipt,
  type ReceiptFilters,
} from "@nodrail/sdk/ledger";
import type { Command, Values } from "../context.ts";
import { table } from "../format.ts";
import { runs } from "./read.ts";
import { UsageError } from "../io.ts";

export const RECEIPTS_USAGE =
  "Usage: nodrail runs receipts [--agent <name>] [--verdict <verdict|none>] [--since <7d|24h|30m|date>] [--limit <1-1000>] [--json]";

const VERDICT = /^[a-z0-9_-]{1,32}$/;

/** The flags as filters; a usage error for any that can't be one. */
export function receiptFilters(
  values: Pick<Values, "agent" | "verdict" | "since" | "limit">,
  now: Date = new Date(),
): ReceiptFilters {
  const limit = values.limit === undefined ? undefined : Number(values.limit);
  if (
    limit !== undefined &&
    (!Number.isInteger(limit) || limit < 1 || limit > MAX_RECEIPTS)
  )
    throw new UsageError(
      `--limit takes a whole number from 1 to ${MAX_RECEIPTS}.`,
    );
  if (values.verdict !== undefined && !VERDICT.test(values.verdict))
    throw new UsageError("--verdict takes a verdict word, or none.");
  let since: Date | undefined;
  try {
    since =
      values.since === undefined ? undefined : parseSince(values.since, now);
  } catch (error) {
    throw new UsageError(`--since: ${(error as Error).message}.`);
  }
  return {
    ...(values.agent ? { agent: values.agent } : {}),
    ...(values.verdict ? { verdict: values.verdict } : {}),
    ...(since ? { since } : {}),
    ...(limit ? { limit } : {}),
  };
}

/**
 * `nodrail runs` lists Cloud's runs; `nodrail runs receipts` reads this
 * machine's ledger, with its own filters.
 */
export function checkRunsArgs({
  args,
  values,
}: {
  args: string[];
  values: Values;
}) {
  if (args.length === 0) {
    if (values.verdict !== undefined || values.since !== undefined)
      throw new UsageError(
        "--verdict and --since go with `nodrail runs receipts`.",
      );
    return;
  }
  if (args.length > 1 || args[0] !== "receipts")
    throw new UsageError(
      "Usage: nodrail runs [--q --agent --outcome --range --key name=value] | runs receipts",
    );
  for (const key of ["q", "outcome", "range", "cursor", "key"] as const)
    if (values[key] !== undefined)
      throw new UsageError(`\`nodrail runs receipts\` doesn't take --${key}.`);
  receiptFilters(values);
}

/** The receipts the ledger for this folder kept, filtered. */
export function localReceipts(
  cwd: string,
  env: Record<string, string | undefined>,
  filters: ReceiptFilters,
) {
  const directory = ledgerDirectory(cwd, env);
  return { directory, receipts: listReceipts(readRuns(directory), filters) };
}

const NOTE = 300;
const short = (text: string) =>
  text.length > NOTE ? `${text.slice(0, NOTE - 1)}…` : text;

/** A declared receipt's top-level text, as a person reads it. */
const textOf = (value: Record<string, unknown> | null) =>
  Object.entries(value ?? {}).flatMap(([name, item]) =>
    typeof item === "string" ? [`    ${name}: ${short(item)}`] : [],
  );

function said(receipt: ListedReceipt) {
  if (receipt.verdict) return receipt.verdict;
  return receipt.state && receipt.state !== "valid"
    ? `${receipt.state} receipt`
    : "no verdict";
}

function receiptLines(receipt: ListedReceipt) {
  const head = table([
    [
      receipt.at.slice(0, 16).replace("T", " "),
      receipt.agent,
      said(receipt),
      `${receipt.run} · ${receipt.step}`,
    ],
  ]);
  return [
    head,
    ...(receipt.reason ? [`    reason: ${short(receipt.reason)}`] : []),
    ...(receipt.lesson ? [`    lesson: ${short(receipt.lesson)}`] : []),
    ...receipt.issues.map((issue) => `    issue ${issue}`),
    ...textOf(receipt.value),
  ];
}

export function receipts(command: Command) {
  const { io, values } = command;
  const { directory, receipts: found } = localReceipts(
    io.cwd,
    io.env,
    receiptFilters(values),
  );
  command.print(found, () =>
    found.length
      ? found.flatMap(receiptLines).join("\n")
      : `No receipts in ${directory} match.`,
  );
  return Promise.resolve();
}

/** `nodrail runs`: Cloud's runs, or with `receipts` this machine's receipts. */
export const runsEntry = (listing: string[]) => ({
  run: (command: Command) =>
    command.args[0] === "receipts" ? receipts(command) : runs(command),
  options: [...listing, "verdict", "since"],
  validate: checkRunsArgs,
});
