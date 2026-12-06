// A rule file's `sources` entry (engine level 5): where declared data may
// come from. `sources.evidence` names the one local producer whose
// runtime-observed events count for an evidence; compile-contracts.ts pins
// it on the evidence's contract. A producer id is only as strong as the
// ledger guard: it says which local program recorded an event, not that
// nobody else could have written that line.
import { z } from "zod";
import { producerId } from "./accountable-document.ts";
import { pick, type Place, type Where } from "./positions.ts";

/**
 * Engine version 5: by evidence name, the one local producer whose
 * runtime-observed events count. `nodrail plan` writes one for each check
 * nodrail.yaml declares (`runtime:check`); a rule file can pin any other
 * evidence the same way.
 */
export const sourcesItem = z.strictObject({
  sources: z.strictObject({
    evidence: z
      .record(z.string().regex(/^[a-z][a-z0-9-]{0,62}$/), producerId)
      .refine((pins) => Object.keys(pins).length <= 50, {
        message: "Pin at most 50 evidences in one entry",
      }),
  }),
});
export type SourcesEntry = z.infer<typeof sourcesItem>["sources"];

/** Each evidence pinned once, whichever file pins it. */
export function addSources(
  sources: SourcesEntry,
  here: Place & { locate: Where },
  store: Map<string, Place & { id: string }>,
  collector: { error(at: Place, message: string): void },
) {
  for (const [name, id] of Object.entries(sources.evidence)) {
    const at = pick(here, [["sources", "evidence", name]], "key");
    const earlier = store.get(name);
    if (earlier)
      collector.error(
        at,
        `sources already pins evidence ${name} at ${earlier.file}:${earlier.line}; pin it once.`,
      );
    else store.set(name, { id, ...at });
  }
}
