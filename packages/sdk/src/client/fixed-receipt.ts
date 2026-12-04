// A fixed receipt's verdict, findings and usage, read without YAML: what
// the Cloud hook sends when its checker chunk can't load, so a missing or
// broken chunk never closes a gate that waits on a fixed receipt. It reads
// only the plain forms agents write (`verdict: pass`, `findings: [a, b]`
// or a `- a` list, `tokens: 12`, `usd: 0.4`) and refuses (null) anything
// else, so it never reads a receipt differently from `parseReceipt`, the
// reader of record. No imports but the block finder: hooks bundle this.
import { readReceiptBlock } from "../receipt-block.ts";

const WORD = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** A value YAML could read as something other than plain text. */
const SPECIAL = /^[\s&*!|>%@`{[\]"',#?:-]|: | #|\\|^(?:true|false|null|~)$/i;
const NUMBERISH = /^[-+.]?\d|^\.(?:inf|nan)$/i;
const AMOUNT = /^\d+(?:\.\d+)?$/;

type Fixed = {
  verdict: string | null;
  findings: string[];
  usage: { tokens?: number; usd?: number };
};

/** A plain or simply quoted scalar's text, or null when it isn't one. */
function scalar(text: string) {
  const value = text.trim();
  const quoted = /^(["'])([^"'\\]*)\1$/.exec(value);
  if (quoted) return { text: quoted[2]!, quoted: true };
  return SPECIAL.test(value) ? null : { text: value, quoted: false };
}

/** A verdict or finding as `parseReceipt` reads it: lowercase, spaces as `_`. */
const word = (text: string) => {
  const found = text.trim().toLowerCase().replace(/\s+/g, "_");
  return WORD.test(found) ? found : null;
};

/** One finding: a word, nothing for what YAML reads as a number; undefined to refuse. */
function finding(text: string) {
  const item = scalar(text);
  if (!item) return undefined;
  if (!item.quoted && NUMBERISH.test(item.text)) return null;
  return word(item.text);
}

/** `[a, b]`, or the `- a` lines below an empty `findings:`; null to refuse. */
function findingsOf(inline: string, items: string[]) {
  const listed = /^\[([^[\]{}]*)\]$/.exec(inline.trim());
  if (inline.trim() && !listed) return null;
  const inside = listed?.[1] ?? "";
  const raw = !listed ? items : inside.trim() ? inside.split(",") : [];
  if (raw.length > 50) return null;
  const kept: string[] = [];
  for (const item of raw) {
    if (!item.trim()) return null;
    const found = finding(item);
    if (found === undefined) return null;
    if (found) kept.push(found);
  }
  return kept;
}

/** Sets one key's reading; false to refuse the receipt. */
function readKey(read: Fixed, key: string, value: string, items: string[]) {
  if (key === "findings") {
    const found = findingsOf(value, items);
    if (!found) return false;
    read.findings = found;
    return true;
  }
  if (items.length) return false;
  if (key === "tokens" || key === "usd") {
    if (!AMOUNT.test(value.trim())) return false;
    read.usage[key] = Number(value.trim());
    return true;
  }
  const plain = scalar(value);
  if (!plain || (!value.trim() && key === "verdict")) return false;
  if (key === "verdict")
    read.verdict =
      !plain.quoted && NUMBERISH.test(plain.text) ? null : word(plain.text);
  return true;
}

/**
 * The receipt at the end of `message`, read for its verdict, findings and
 * usage only; null when it holds anything this reader can't be sure of.
 */
export function readFixedReceipt(message: string): Fixed | null {
  const body = readReceiptBlock(message)?.body;
  const read: Fixed = { verdict: null, findings: [], usage: {} };
  if (body === undefined) return read;
  const lines = body.split("\n");
  const seen = new Set<string>();
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!line.trim()) continue;
    const pair = /^([a-z][a-z0-9_]*):(?: (.*)|)$/.exec(line);
    if (!pair || seen.has(pair[1]!)) return null;
    seen.add(pair[1]!);
    const items: string[] = [];
    while (/^\s+-\s/.test(lines[index + 1] ?? "")) {
      items.push(lines[index + 1]!.replace(/^\s+-\s+/, ""));
      index += 1;
    }
    if (!readKey(read, pair[1]!, pair[2] ?? "", items)) return null;
  }
  return read;
}
