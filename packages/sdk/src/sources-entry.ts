// A rule file's `sources` entry (engine level 5): the one local producer
// whose runtime-observed events count for an evidence. compile-contracts.ts
// pins it on the evidence's contract.
import { z } from "zod";
import { producerId } from "./accountable-document.ts";
import { pick, type Place, type Where } from "./positions.ts";

/**
 * Engine version 5: the one local producer whose runtime-observed events
 * count for an evidence, by evidence name. `nodrail plan` writes one for
 * each check nodrail.yaml declares (`runtime:check`); a rule file can pin
 * any other evidence the same way.
 */
export const sourcesItem = z.strictObject({
  sources: z
    .record(z.string().regex(/^[a-z][a-z0-9-]{0,62}$/), producerId)
    .refine((sources) => Object.keys(sources).length <= 50, {
      message: "Pin at most 50 evidences in one entry",
    }),
});

/** Each evidence pinned once, whichever file pins it. */
export function addSources(
  sources: Record<string, string>,
  here: Place & { locate: Where },
  store: Map<string, Place & { id: string }>,
  collector: { error(at: Place, message: string): void },
) {
  for (const [name, id] of Object.entries(sources)) {
    const earlier = store.get(name);
    if (earlier)
      collector.error(
        pick(here, [["sources", name]], "key"),
        `sources already pins ${name} at ${earlier.file}:${earlier.line}; pin it once.`,
      );
    else store.set(name, { id, ...pick(here, [["sources", name]]) });
  }
}
