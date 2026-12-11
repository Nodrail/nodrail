// The run limit leases as a person reads them (`nodrail leases list`),
// and as `nodrail job run` finds an ended attempt's: read only, no lock.
import { current, digest, fileOf, leaseExpiry, read } from "./lease-store.ts";

/**
 * The leases held now, oldest first, as `nodrail leases list` shows them;
 * `only` those on one limit's value. Reads only, and takes no lock.
 */
export function listLeases(
  directory: string,
  now: Date,
  only?: { limit: string; value: string },
) {
  const value = only && digest(only.value);
  return read(fileOf(directory))
    .filter(
      (lease) => !only || (lease.limit === only.limit && lease.value === value),
    )
    .map((lease) => ({
      session: lease.session.slice(0, 12),
      limit: lease.limit,
      holds: !lease.call
        ? ("session" as const)
        : lease.kind === "call"
          ? ("call" as const)
          : ("dispatch" as const),
      run: lease.run,
      started_at: lease.started_at,
      last_seen_at: lease.seen_at,
      expires_at: new Date(leaseExpiry(lease)).toISOString(),
      expired: !current(lease, now),
    }))
    .sort((a, b) => a.started_at.localeCompare(b.started_at));
}
