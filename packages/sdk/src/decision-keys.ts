// Whether the control plane takes a run's `keys`. One from before keys
// refuses a decision or step whose run names them, as a field it doesn't
// know (INVALID_INPUT), and would never see that run. So such a refusal is
// tried once more without them, and when that goes through the sender
// remembers, for a day, to leave keys out up front: the control plane may
// be upgraded since. Kept apart so a capability handshake can replace it.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** How long a control plane is taken not to know keys. */
export const NO_KEYS_FOR_MS = 24 * 60 * 60 * 1000;
const FILE = "no-keys.json";

/** Whether the item names its run's keys. */
const hasKeys = (item: Record<string, unknown>) => {
  const keys = (item.run as { keys?: unknown } | undefined)?.keys;
  return typeof keys === "object" && keys !== null;
};

/** Refused as invalid while naming its run's keys: worth a try without them. */
export const refusedForKeys = (item: Record<string, unknown>, code: unknown) =>
  code === "INVALID_INPUT" && hasKeys(item);

/** The item with no keys on its run; the same item when it has none. */
export function withoutKeys(item: Record<string, unknown>) {
  if (!hasKeys(item)) return item;
  const { keys: _keys, ...run } = item.run as Record<string, unknown>;
  return { ...item, run };
}

/** What the sender knows of the control plane: whether it takes keys. */
export type KeysAccepted = { accepted: () => boolean; refused: () => void };

/** What the sender's folder remembers of it, until it runs out. */
export function keysAccepted(
  folder: string,
  now: () => number = Date.now,
): KeysAccepted {
  const file = join(folder, FILE);
  let until = 0;
  try {
    const kept = JSON.parse(readFileSync(file, "utf8")) as { until?: unknown };
    if (typeof kept.until === "number") until = kept.until;
  } catch {
    // Nothing remembered.
  }
  return {
    accepted: () => now() >= until,
    refused: () => {
      if (now() < until) return;
      until = now() + NO_KEYS_FOR_MS;
      try {
        writeFileSync(file, JSON.stringify({ until }));
      } catch {
        // Unremembered, the next batch is refused and resent once more.
      }
    },
  };
}
