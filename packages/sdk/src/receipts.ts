// Reading the receipt an agent ends its work with:
//
//   ```nodrail-receipt
//   verdict: pass
//   findings: [correctness]
//   reason: the retry loop never ends when the queue is empty
//   lesson: check the empty case first
//   ```
//
// `reason` and `lesson` are the agent's own words: the local ledger keeps
// them, and nothing sends them anywhere.
//
// It counts only as the last thing in the message, so a receipt quoted in the
// middle of a report, or an example of one, never settles a step.
import { parse } from "yaml";
import { z } from "zod";
import { readReceiptBlock } from "./receipt-block.ts";
import { verdict } from "./policies.ts";
import { MAX_RECEIPT_NOTE } from "./runs.ts";

export { MAX_RECEIPT_TEXT, receiptBlock } from "./receipt-block.ts";

export type Receipt = {
  verdict: string | null;
  findings: string[];
  usage: { tokens?: number; usd?: number };
  /** Why, in the agent's words; local only. */
  reason?: string;
  /** What to do differently next time; local only. */
  lesson?: string;
};

const word = (value: unknown) =>
  typeof value === "string"
    ? value.trim().toLowerCase().replace(/\s+/g, "_")
    : null;

const body = z
  .object({
    verdict: z.unknown().optional(),
    findings: z.array(z.unknown()).max(50).optional(),
    tokens: z.number().nonnegative().finite().optional(),
    usd: z.number().nonnegative().finite().optional(),
    reason: z.unknown().optional(),
    lesson: z.unknown().optional(),
  })
  // Other keys are the agent's notes. `agent` is ignored: who ran comes from the dispatch.
  .passthrough();

/** A note as the ledger keeps it: trimmed text, cut at MAX_RECEIPT_NOTE; else none. */
const note = (value: unknown) => {
  const text = typeof value === "string" ? value.trim() : "";
  return text ? text.slice(0, MAX_RECEIPT_NOTE) : undefined;
};

/**
 * The receipt at the very end of a message, or null when there isn't one.
 * Only the end of the message is read, and a block longer than
 * MAX_RECEIPT_TEXT is no receipt, here and in Cloud alike.
 */
export function parseReceipt(message: string): Receipt | null {
  const text = readReceiptBlock(message)?.body;
  if (text === undefined) return null;
  let raw: unknown;
  try {
    raw = parse(text, { schema: "core", uniqueKeys: true });
  } catch {
    return null;
  }
  const parsed = body.safeParse(raw);
  if (!parsed.success) return null;
  const said = verdict.safeParse(word(parsed.data.verdict));
  const findings = (parsed.data.findings ?? [])
    .map(word)
    .filter(
      (item): item is string =>
        item !== null && verdict.safeParse(item).success,
    );
  const { tokens, usd } = parsed.data;
  const reason = note(parsed.data.reason);
  const lesson = note(parsed.data.lesson);
  return {
    verdict: said.success ? said.data : null,
    findings,
    usage: {
      ...(tokens === undefined ? {} : { tokens }),
      ...(usd === undefined ? {} : { usd }),
    },
    ...(reason === undefined ? {} : { reason }),
    ...(lesson === undefined ? {} : { lesson }),
  };
}
