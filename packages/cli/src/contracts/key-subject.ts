// What a result about a key (`evidence.<name>.subject: key.<key>`, engine
// level 10) is about: this run's value of the key, as the hook pinned it,
// else as the environment or branch gives it. Never a tool's argument: an
// agent can't record a result for another issue than the one it works on.
import { keysField } from "@nodrail/sdk";
import { QUERY_ENGINE_LEVEL } from "@nodrail/sdk/yaml";
import { runKey } from "@nodrail/sdk/hook-runs";
import { currentKeys } from "@nodrail/sdk/ledger";
import { parse } from "yaml";
import { CliError } from "../io.ts";

/** The key an evidence's results are about, or null for a revision or none. */
export const subjectKey = (subject: string | undefined): string | null =>
  subject?.startsWith("key.") ? subject.slice("key.".length) : null;

/**
 * The run's value of `key`: the hook's pin for the run this folder joins
 * (NODRAIL_RUN, else its branch's), else what the environment or branch
 * gives. Refused, saying why, when there is none.
 */
export function keySubject(
  place: { cwd: string; env: Record<string, string | undefined> },
  manifest: string | null,
  { evidence, key }: { evidence: string; key: string },
): { kind: "key"; key: string; value: string } {
  const declared = keysField.safeParse(
    (parse(manifest ?? "") as { keys?: unknown } | null)?.keys ?? {},
  );
  const declaration = declared.success ? declared.data[key] : undefined;
  if (!declaration)
    throw new CliError(
      `${evidence} is about key ${key}, which nodrail.yaml doesn't declare.`,
    );
  const run = runKey(place.cwd, null, place.env, { pin: false }) ?? "";
  const value = currentKeys(place.cwd, run, place.env, { [key]: declaration })[
    key
  ];
  if (!value)
    throw new CliError(
      `${evidence} is about this run's ${key}, and none is known here: ${key} comes from ${declaration.from.join(", ")}.`,
    );
  return { kind: "key", key, value };
}

/** Level 10 when nodrail.yaml declares evidence about a key, else null. */
export const keyedLevel = (evidence: Record<string, unknown>) =>
  Object.values(evidence).some(
    (declared) =>
      subjectKey(String((declared as { subject?: unknown })?.subject)) !== null,
  )
    ? QUERY_ENGINE_LEVEL
    : null;

/** The variable a check about a key reads its value from: NODRAIL_KEY_ISSUE. */
export const keyVariable = (key: string) => `NODRAIL_KEY_${key.toUpperCase()}`;
