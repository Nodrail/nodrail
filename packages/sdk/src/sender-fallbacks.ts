// What an older control plane refuses, remembered per feature: when it
// answers a new form with INVALID_INPUT, the sender sends that item again
// in a form it accepts, and for a while sends that form up front, so one
// refusal doesn't cost every later item a round trip. Kept beside the
// queue, so each destination remembers its own server. A feature is
// tried again once its mark expires, so an upgraded server is used.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const FILE = "fallbacks.json";

/** How long a refusal is remembered. */
export const FALLBACK_TTL_MS = 24 * 60 * 60 * 1000;

/** A feature an older control plane may not know, by the form it sends. */
export type Feature = "checked-receipt";

function read(folder: string): Record<string, number> {
  try {
    const kept = JSON.parse(
      readFileSync(join(folder, FILE), "utf8"),
    ) as unknown;
    return typeof kept === "object" && kept !== null && !Array.isArray(kept)
      ? (kept as Record<string, number>)
      : {};
  } catch {
    return {};
  }
}

/** Whether the server here refused this feature within the last TTL. */
export function usesFallback(
  folder: string,
  feature: Feature,
  now = Date.now(),
) {
  const until = read(folder)[feature];
  return typeof until === "number" && until > now;
}

/** Remembers that the server here refused this feature. Never throws. */
export function rememberFallback(
  folder: string,
  feature: Feature,
  now = Date.now(),
) {
  try {
    writeFileSync(
      join(folder, FILE),
      JSON.stringify({ ...read(folder), [feature]: now + FALLBACK_TTL_MS }),
    );
  } catch {
    // Without the mark the next item is just tried in the new form first.
  }
}

/** A refusal of the body's form, as opposed to a refusal of its credential. */
export const refusedForm = (answer: { status: number; code: string }) =>
  (answer.status === 400 || answer.status === 422) &&
  answer.code === "INVALID_INPUT";
