// What plan notes about gates on a declared check's evidence. A check
// records what it observed ({ exit_code, started_at, finished_at,
// definition }, and the fields its `record` derives); it gives a run no
// meaning of its own. So plan says, for information, where the team's
// declarations make a gate open on a run that exited non-zero, or never open.
import { isAccountable, type AccountableDocument } from "@nodrail/sdk";
import { declaredChecks } from "@nodrail/sdk/yaml";
import { parse } from "yaml";
import {
  acceptsNonZero,
  judgeRun,
  type CheckConfig,
} from "../project/check-result.ts";
import { readProject, type ProposedProject } from "../project/project.ts";
import { keyCheckNotes } from "../contracts/check-subjects.ts";
import { effectiveDocument, evidenceNeeds } from "./accountable.ts";

/** The checks nodrail.yaml declares, or none when it can't be read. */
export function manifestChecks(
  manifest: string | null,
): Map<string, CheckConfig> {
  try {
    const checks = declaredChecks.safeParse(
      (parse(manifest ?? "") as { checks?: unknown } | null)?.checks ?? {},
    );
    return new Map(checks.success ? Object.entries(checks.data) : []);
  } catch {
    return new Map();
  }
}

/** The notes on gate requirements that read a declared check's evidence. */
export function checkGateNotes(
  project: { root: string; proposed?: ProposedProject },
  effective: string,
): string[] {
  const manifest = (project.proposed ?? readProject(project.root)).manifest;
  const checks = manifestChecks(manifest);
  if (checks.size === 0) return [];
  const notes = keyCheckNotes(manifest);
  const document = effectiveDocument(effective);
  if (!document || !isAccountable(document)) return notes;
  return [...notes, ...gateNotes(document, checks)];
}

function gateNotes(
  document: AccountableDocument,
  checks: Map<string, CheckConfig>,
) {
  return evidenceNeeds(document).flatMap(({ gateName, need }) => {
    const contract = document.evidence[need.evidence];
    const check = checks.get(need.evidence);
    if (!check || !contract) return [];
    const success = judgeRun(contract, check, 0);
    if (success.state !== "valid") {
      const issues = success.issues.map((i) => `${i.path}: ${i.code}`);
      return [
        `Gate "${gateName}" never opens on ${need.evidence}: its contract refuses even a run that exits 0 (${issues.join(", ")}). The check records exit_code, started_at, finished_at and definition where the contract declares them; derive any other field the contract requires with checks.${need.evidence}.record.`,
      ];
    }
    if (need.where.length === 0 && acceptsNonZero(contract, check))
      return [
        `Gate "${gateName}" opens on any valid ${need.evidence} result, a run that exits non-zero included: its contract accepts one and the requirement has no where. Add a where, such as where: { exit_code: 0 }, or let the contract accept only that (exit_code: { type: integer, min: 0, max: 0 }).`,
      ];
    return [];
  });
}
