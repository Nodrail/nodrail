// A fixed receipt's verdict, findings and usage, read without YAML: what
// the Cloud hook sends when its checker chunk can't load, so a missing or
// broken chunk never closes a gate that waits on a fixed receipt. It reads
// the plain forms agents write (`verdict: pass`, `findings: [a, b]` or a
// `- a` list, `tokens: 12`, `usd: 0.4`); anything else counts as absent.
// The checker's `parseReceipt` stays the reader of record. No imports but
// the block finder: hooks bundle this.
import { readReceiptBlock } from "../receipt-block.ts";

const WORD = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** A verdict or finding as `parseReceipt` reads it: lowercase, spaces as `_`. */
const word = (text: string) => {
  const found = text
    .trim()
    .replace(/^(["'])(.*)\1$/, "$2")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_");
  return WORD.test(found) ? found : null;
};

const amount = (text: string) => {
  const value = Number(text.trim());
  return text.trim() !== "" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
};

/** `[a, b]`, or the `- a` lines that follow an empty `findings:`. */
function findingsOf(inline: string, rest: string[]) {
  const listed = /^\[(.*)\]$/.exec(inline.trim());
  const items = listed
    ? (listed[1] ?? "").split(",").filter((item) => item.trim())
    : inline.trim()
      ? []
      : rest.map((line) => /^\s+-\s+(.*)$/.exec(line)?.[1] ?? null);
  const kept: string[] = [];
  for (const item of items) {
    if (item === null) break;
    const found = word(item);
    if (found) kept.push(found);
  }
  return kept;
}

/** The receipt at the end of `message`, read for its verdict, findings and usage only. */
export function readFixedReceipt(message: string) {
  const body = readReceiptBlock(message)?.body;
  const read = {
    verdict: null as string | null,
    findings: [] as string[],
    usage: {} as { tokens?: number; usd?: number },
  };
  if (body === undefined) return read;
  const lines = body.split("\n");
  lines.forEach((line, index) => {
    const pair = /^([a-z]+):(.*)$/.exec(line);
    if (!pair) return;
    const [, key, value = ""] = pair;
    if (key === "verdict") read.verdict = word(value);
    if (key === "findings")
      read.findings = findingsOf(value, lines.slice(index + 1));
    if (key === "tokens" || key === "usd") {
      const number = amount(value);
      if (number !== undefined) read.usage[key] = number;
    }
  });
  return read;
}
