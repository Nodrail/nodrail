/**
 * An object setting with nodrail's entries set: those it set before and no
 * longer needs out, everyone else's kept. Left out when it ends up empty and
 * wasn't there.
 */
export function mergeEntries(
  value: Record<string, unknown>,
  key: string,
  before: readonly string[],
  now: Record<string, unknown>,
) {
  const had = value[key];
  const entries = {
    ...(had !== null && typeof had === "object" && !Array.isArray(had)
      ? (had as Record<string, unknown>)
      : {}),
  };
  for (const name of before) delete entries[name];
  Object.assign(entries, now);
  if (Object.keys(entries).length > 0 || had !== undefined)
    value[key] = entries;
}
