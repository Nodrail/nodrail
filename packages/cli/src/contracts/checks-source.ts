// The generated `sources` entry that pins each declared check's evidence
// to the check runner.
import { CHECK_PRODUCER } from "@nodrail/sdk/ledger";
import { ACCOUNTABLE_ENGINE_LEVEL } from "@nodrail/sdk/contracts";
import { declaredChecks } from "@nodrail/sdk/yaml";
import { parse, stringify } from "yaml";

/** The generated entry that pins each declared check's evidence to the check runner. */
export const CHECKS_SOURCE = "nodrail.yaml (checks)";

/**
 * A `sources` entry for the checks nodrail.yaml declares, or null without
 * any: a check's evidence counts only when the check runner recorded it,
 * never another local producer such as \`nodrail evidence run\`. The
 * manifest is checked in full elsewhere; one that can't be read pins none.
 */
export function checksSource(manifest: string): {
  name: string;
  text: string;
} | null {
  let checks: string[];
  try {
    const raw = (parse(manifest) as { checks?: unknown } | null)?.checks;
    const parsed = declaredChecks.safeParse(raw ?? {});
    checks = parsed.success ? Object.keys(parsed.data) : [];
  } catch {
    return null;
  }
  if (!checks.length) return null;
  const entry = [
    { required_engine_version: ACCOUNTABLE_ENGINE_LEVEL },
    {
      sources: {
        evidence: Object.fromEntries(
          checks.map((name) => [name, CHECK_PRODUCER]),
        ),
      },
    },
  ];
  return {
    name: CHECKS_SOURCE,
    text: `# Each check nodrail.yaml declares: its evidence counts only when the
# check runner (nodrail mcp --allow-checks) recorded it.
${stringify(entry, { lineWidth: 0 })}`,
  };
}
