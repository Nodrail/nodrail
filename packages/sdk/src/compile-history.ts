// Engine level 10 for evidence read by history: an evidence about a key
// (`subject: key.<name>`), and a requirement with `max_age`, `count` or a
// key subject. An older engine refuses the file instead of reading them as
// "the latest result about this revision".
import type { Compiling } from "./compile-runs.ts";
import { levelOf } from "./compile-queries.ts";
import { pick } from "./positions.ts";
import type { RequirementEntry } from "./run-entries.ts";
import { ACCOUNTABLE_ENGINE_LEVEL } from "./shapes/limits.ts";

export { historyOf } from "./shapes/subjects.ts";

/** A `sources` entry needs engine level 5 in its own file. */
export function checkSourceLevels(compiling: Compiling, tooLow: string) {
  for (const place of compiling.state.sources?.values() ?? [])
    if (levelOf(compiling, place.file) < ACCOUNTABLE_ENGINE_LEVEL)
      compiling.collector.error(place, tooLow);
}

export const HISTORY_ENGINE_LEVEL = 10;

const tooLow = (what: string) =>
  `${what} needs required_engine_version: ${HISTORY_ENGINE_LEVEL} in this file, so older engines refuse it.`;

/** Evidence read by key, age or count. */
const byHistory = (need: RequirementEntry) =>
  need.evidence !== undefined &&
  (need.count !== undefined ||
    need.max_age !== undefined ||
    need.subject?.startsWith("key.") === true);

/** Each place that reads evidence by history in a file below level 10. */
export function checkHistoryLevels(compiling: Compiling) {
  const { contracts } = compiling.state;
  const keyed = Object.values(contracts?.contracts.evidence ?? {}).some(
    (declared) =>
      String((declared as { subject?: unknown })?.subject).startsWith("key."),
  );
  if (
    contracts &&
    keyed &&
    levelOf(compiling, contracts.file) < HISTORY_ENGINE_LEVEL
  )
    compiling.collector.error(
      pick(contracts, [["contracts", "evidence"]], "key"),
      tooLow("Evidence about a key"),
    );
  for (const gate of compiling.state.gates.values())
    (gate.requires ?? []).forEach((need, index) => {
      if (
        byHistory(need) &&
        levelOf(compiling, gate.file) < HISTORY_ENGINE_LEVEL
      )
        compiling.collector.error(
          pick(gate, [["requires", index]]),
          tooLow("Evidence by key, age or count"),
        );
    });
}
