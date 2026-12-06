// What plan notes about gates on a declared check's evidence: Nodrail gives
// a check's result no meaning of its own, so a gate that names a check whose
// contract accepts a failure, with no `where`, opens on a failed run too.
import { isAccountable } from "@nodrail/sdk";
import { declaredChecks } from "@nodrail/sdk/yaml";
import { parse } from "yaml";
import { acceptsFailure } from "../project/check-result.ts";
import { readProject, type ProposedProject } from "../project/project.ts";
import { effectiveDocument, evidenceNeeds } from "./accountable.ts";

/** The check names nodrail.yaml declares, or none when it can't be read. */
function checkNames(manifest: string | null): Set<string> {
  try {
    const checks = declaredChecks.safeParse(
      (parse(manifest ?? "") as { checks?: unknown } | null)?.checks ?? {},
    );
    return new Set(checks.success ? Object.keys(checks.data) : []);
  } catch {
    return new Set();
  }
}

/** One note per gate requirement a failed check can meet, for information. */
export function checkGateNotes(
  project: { root: string; proposed?: ProposedProject },
  effective: string,
): string[] {
  const checks = checkNames(
    (project.proposed ?? readProject(project.root)).manifest,
  );
  if (checks.size === 0) return [];
  const document = effectiveDocument(effective);
  if (!document || !isAccountable(document)) return [];
  return evidenceNeeds(document).flatMap(({ gateName, need }) => {
    const contract = document.evidence[need.evidence];
    if (!checks.has(need.evidence) || need.where.length > 0 || !contract)
      return [];
    return acceptsFailure(contract)
      ? [
          `Gate "${gateName}" opens on any valid ${need.evidence} result, a failed run included: its contract accepts a failure and the requirement has no where. Add where: { status: passed }, or let the contract accept only status: passed.`,
        ]
      : [];
  });
}
