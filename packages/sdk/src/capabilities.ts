// What the control plane reads, as it says itself: `GET
// /runtime/capabilities` answers its features (CONTROL_PLANE_FEATURES),
// and a server without that route (404) reads none of them, as every
// server since `@nodrail/sdk` 0.12.0 does. Any other answer says nothing:
// the queue waits for the next sender. The answer is kept beside the
// queue (`capabilities.json`) for CAPABILITIES_TTL_MS, so a sender asks
// at most once a TTL, and an upgraded server is used within one. Each
// item goes in the form the server reads (`forServer`).
import { readFileSync, rmSync, writeFileSync } from "node:fs";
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

/** The answer kept in `folder`, while it holds: never past one TTL from now. */
function kept(folder: string, now: number): Features | null {
  try {
    const raw = JSON.parse(readFileSync(join(folder, FILE), "utf8")) as unknown;
    if (
      isRecord(raw) &&
      typeof raw.until === "number" &&
      raw.until > now &&
      raw.until - now <= CAPABILITIES_TTL_MS
    )
      return names(raw.features) ? new Set(raw.features) : null;
  } catch {
    // Nothing kept: the server is asked.
  }
  return null;
}

/**
 * The features a server answered: none from one without the route (404),
 * null when it said nothing usable (any other refusal, or a 200 without a
 * list of names).
 */
export function featuresOf(status: number, json: unknown): string[] | null {
  if (status === 404) return [];
  const features = isRecord(json) ? json.features : undefined;
  return status === 200 && names(features) ? features : null;
}

/**
 * What the server behind `folder`'s queue reads: kept, else asked with
 * `ask` and kept. A failure `ask` throws (the network, 5xx) is the
 * caller's, and so is an answer that says nothing usable (a 401, 403 or
 * other refusal, a 200 without features): it throws, and nothing is sent.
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
  if (features === null)
    throw new Error(
      `The control plane answered ${answer.status} for its capabilities`,
    );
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

/** Forgets what `folder`'s server was said to read, so the next ask is fresh. */
export function forgetFeatures(folder: string) {
  rmSync(join(folder, FILE), { force: true });
}

const reads = (features: Features, feature: ControlPlaneFeature) =>
  features.has(feature);

/**
 * An item in the form the server reads: without its run's `keys` unless it
 * reads `run.keys`; a checked receipt as `reading` (a fixed receipt's
 * verdict, findings and usage), or none, unless it reads `receipt.checked`;
 * a decision without `recorded`, unless it reads `decision.recorded`; a
 * job attempt's start or end without its `lifecycle`, unless it reads
 * `run.lifecycle`: what is left of it then isn't sent at all; a published
 * revision without its webhook `notifications`, unless it reads
 * `notifications.webhook`.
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
  if (!reads(features, "run.lifecycle") && "lifecycle" in sent) {
    const { lifecycle: _lifecycle, ...rest } = sent;
    sent = rest;
  }
  if (!reads(features, "notifications.webhook") && "notifications" in sent) {
    const { notifications: _notifications, ...rest } = sent;
    sent = rest;
  }
  if (!reads(features, "decision.recorded") && "recorded" in sent) {
    const { recorded: _recorded, ...rest } = sent;
    sent = rest;
  }
  const run = sent.run;
  if (!reads(features, "run.keys") && isRecord(run) && "keys" in run) {
    const { keys: _keys, ...bare } = run;
    sent = { ...sent, run: bare };
  }
  return sent;
}
