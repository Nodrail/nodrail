// What the control plane reads, as it says itself: `GET
// /runtime/capabilities` answers its features (CONTROL_PLANE_FEATURES),
// and a server without that route reads none of them, as every server
// since `@nodrail/sdk` 0.12.0 does. The answer is kept beside the queue
// for CAPABILITIES_TTL_MS, so a sender asks at most once a TTL and an
// upgraded server is used within one. Each item goes in the form the
// server reads (`forServer`): never sent, refused and sent again.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ControlPlaneFeature } from "./protocol.ts";

/** How long a server's answer is kept. */
export const CAPABILITIES_TTL_MS = 60 * 60 * 1000;
const FILE = "capabilities.json";

export type Features = ReadonlySet<string>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const names = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** The answer kept in `folder`, while it holds. */
function kept(folder: string, now: number): Features | null {
  try {
    const raw = JSON.parse(readFileSync(join(folder, FILE), "utf8")) as unknown;
    if (isRecord(raw) && typeof raw.until === "number" && raw.until > now)
      return names(raw.features) ? new Set(raw.features) : null;
  } catch {
    // Nothing kept: the server is asked.
  }
  return null;
}

/**
 * The features a server answered: none from one without the route (404),
 * null when it said nothing usable (another refusal), so it is asked again.
 */
export function featuresOf(status: number, json: unknown): string[] | null {
  if (status === 404) return [];
  const features = isRecord(json) ? json.features : undefined;
  return status === 200 && names(features) ? features : null;
}

/**
 * What the server behind `folder`'s queue reads: kept, else asked with
 * `ask` and kept. A failure `ask` throws (the network, 5xx) is the
 * caller's; an answer that says nothing usable counts as none, unkept.
 */
export async function serverFeatures(
  folder: string,
  ask: () => Promise<{ status: number; json: unknown }>,
  now = Date.now(),
): Promise<Features> {
  const known = kept(folder, now);
  if (known) return known;
  const answer = await ask();
  const features = featuresOf(answer.status, answer.json);
  if (features === null) return new Set();
  try {
    writeFileSync(
      join(folder, FILE),
      JSON.stringify({ until: now + CAPABILITIES_TTL_MS, features }),
    );
  } catch {
    // Unkept, the next sender asks again.
  }
  return new Set(features);
}

const reads = (features: Features, feature: ControlPlaneFeature) =>
  features.has(feature);

/**
 * An item in the form the server reads: without its run's `keys` unless it
 * reads `run.keys`; a checked receipt as `reading` (a fixed receipt's
 * verdict, findings and usage), or none, unless it reads `receipt.checked`.
 */
export function forServer(
  item: Record<string, unknown>,
  features: Features,
  reading?: Record<string, unknown>,
): Record<string, unknown> {
  let sent = item;
  const { receipt } = sent;
  if (
    !reads(features, "receipt.checked") &&
    isRecord(receipt) &&
    "checked" in receipt
  ) {
    const { receipt: _checked, ...rest } = sent;
    sent = reading ? { ...rest, receipt: reading } : rest;
  }
  const run = sent.run;
  if (!reads(features, "run.keys") && isRecord(run) && "keys" in run) {
    const { keys: _keys, ...bare } = run;
    sent = { ...sent, run: bare };
  }
  return sent;
}
