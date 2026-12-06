// Reading a receipt an agent ends its work with when it has no declared
// contract: with the default shape (DEFAULT_RECEIPT, receipt-block.ts),
//
//   ```nodrail-receipt
//   verdict: pass
//   findings: [correctness]
//   ```
//
// It counts only as the last thing in the message, so a receipt quoted in the
// middle of a report, or an example of one, never settles a step.
import { parse } from "yaml";
import { z } from "zod";
import {
  DEFAULT_RECEIPT,
  MAX_FINDINGS,
  readReceiptBlock,
  type Receipt,
} from "./receipt-block.ts";
import { verdict } from "./policies.ts";

export {
  DEFAULT_RECEIPT,
  MAX_RECEIPT_TEXT,
  receiptBlock,
} from "./receipt-block.ts";
export type { Receipt };

type Key = keyof typeof DEFAULT_RECEIPT;
const holding = {
  word: z.unknown(),
  words: z.array(z.unknown()).max(MAX_FINDINGS),
  amount: z.number().nonnegative().finite(),
};
const keys = {} as Record<Key, z.ZodOptional<z.ZodType>>;
for (const [key, { holds }] of Object.entries(DEFAULT_RECEIPT))
  keys[key as Key] = holding[holds].optional();
// Other keys are the agent's notes. `agent` is ignored: who ran comes from the dispatch.
const fixedReceipt = z.object(keys).passthrough();

/** A word as the default shape holds it, or null when it isn't one. */
const word = (value: unknown) => {
  const said =
    typeof value === "string"
      ? verdict.safeParse(value.trim().toLowerCase().replace(/\s+/g, "_"))
      : null;
  return said?.success ? said.data : null;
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
  const parsed = fixedReceipt.safeParse(raw);
  if (!parsed.success) return null;
  const read: Receipt = { verdict: null, findings: [], usage: {} };
  for (const [key, { role }] of Object.entries(DEFAULT_RECEIPT)) {
    const value = parsed.data[key as Key];
    if (role === "verdict") read.verdict = word(value);
    else if (role === "findings")
      read.findings = ((value ?? []) as unknown[])
        .map(word)
        .filter((item) => item !== null);
    else if (typeof value === "number")
      read.usage[key as keyof Receipt["usage"]] = value;
  }
  return read;
}

/** The receipt at the end of a message read with the default shape; empty without one. */
export const fixedReading = (message: string | null): Receipt =>
  parseReceipt(message ?? "") ?? { verdict: null, findings: [], usage: {} };
