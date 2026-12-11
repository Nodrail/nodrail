// A run limit's bounded wait (`wait`, engine level 12): a call that finds a
// limit full may be held for its declared seconds while another call holds
// the slot, never for a person. The hook asks before the run lock, so a
// waiting call stalls no other event of its run; each try is a fresh
// admission under the lease store's lock, which is never held while waiting.
import {
  limitPer,
  runLimitReason,
  type RunLimit,
} from "./coordination-rules.ts";
import { leaseExpiry, type FullLease } from "./lease-store.ts";
import { said } from "./limit-values.ts";

/** A run named by a session id is never shown, as the control plane doesn't. */
const shown = (run: string) => (run.startsWith("session:") ? null : run);

/** How often a waiting call asks again. */
export const POLL_MS = 250;

/** Sleeps this thread: the hook decides a call synchronously. */
const pause = (ms: number) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const denying = (full: readonly FullLease[]) =>
  full.filter(({ limit }) => limit.mode !== "warn");

/**
 * The seconds a refused call may wait: the least `wait` of the limits that
 * refuse it, none when one of them doesn't wait.
 */
export function waitFor(
  full: readonly FullLease[],
  limits: readonly RunLimit[],
) {
  const refusing = denying(full);
  if (!refusing.length) return 0;
  return Math.min(
    ...refusing.map(
      ({ limit }) => limits.find((each) => each.id === limit.id)?.wait ?? 0,
    ),
  );
}

/**
 * Admits the call and, while a limit that waits is full, asks again until a
 * slot frees or its time is up: the admission that let it in, or the last
 * refusal and how long it waited.
 */
export function admitWaiting<T extends { full: FullLease[] }>(
  admit: (now: Date) => T,
  limits: readonly RunLimit[],
  start: Date,
): { result: T; waited: number | null } {
  let result = admit(start);
  const seconds = waitFor(result.full, limits);
  if (!seconds) return { result, waited: null };
  const began = Date.now();
  const deadline = began + seconds * 1000;
  for (let left = deadline - began; left > 0; left = deadline - Date.now()) {
    pause(Math.min(POLL_MS, left));
    result = admit(new Date(start.getTime() + (Date.now() - began)));
    if (!denying(result.full).length) return { result, waited: null };
  }
  return { result, waited: seconds };
}

/** A limit its holders fill, said with the oldest of them. */
export function fullAnswer(
  { limit, active, holder }: FullLease,
  value: string,
  now: Date,
  { waited = null, ...of }: RunLimit & { waited?: number | null },
) {
  const seconds = (ms: number) => Math.max(0, ms / 1000);
  const per = limitPer(of);
  return said(
    of,
    runLimitReason({
      ...of,
      max: limit.max,
      active,
      ...(per ? { value } : {}),
      ...(waited === null ? {} : { waited_seconds: waited }),
      holder: {
        run: shown(holder.run),
        session: holder.session.slice(0, 12),
        idle_seconds: seconds(now.getTime() - Date.parse(holder.seen_at)),
        expires_in_seconds: seconds(leaseExpiry(holder) - now.getTime()),
      },
    }),
    active,
  );
}
