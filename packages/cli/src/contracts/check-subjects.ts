// A check's subject and its evidence's agree: a check about the code
// (`work`, `commit`) records evidence about a revision, and a check about
// nothing in the code (`none`) records evidence about the run's key. Any
// other pairing would record results no gate could read.
import { declaredChecks } from "@nodrail/sdk/yaml";
import { parse } from "yaml";
import { CliError } from "../io.ts";
import { subjectKey } from "./key-subject.ts";

/** Each mismatch between a check and its evidence's subject, said with the fix. */
export function checkSubjectProblems(manifest: string): string[] {
  let raw: { checks?: unknown; evidence?: Record<string, unknown> } | null;
  try {
    raw = parse(manifest) as typeof raw;
  } catch {
    return [];
  }
  const checks = declaredChecks.safeParse(raw?.checks ?? {});
  if (!checks.success) return [];
  return Object.entries(checks.data).flatMap(([name, check]) => {
    const declared = (raw?.evidence?.[name] as { subject?: unknown } | null)
      ?.subject;
    const subject = typeof declared === "string" ? declared : "none";
    const keyed = subjectKey(subject) !== null;
    if (check.subject === "none" && !keyed)
      return [
        `check ${name} has subject: none, so its evidence ${name} must be about a key (subject: key.<name>), not ${subject}`,
      ];
    if (check.subject !== "none" && keyed)
      return [
        `check ${name} runs on the ${check.subject}, but its evidence ${name} is about ${subject}; give the check subject: none`,
      ];
    return [];
  });
}

/** Refuses a manifest whose checks would record results no gate reads. */
export function refuseCheckSubjects(manifest: string) {
  const problems = checkSubjectProblems(manifest);
  if (problems.length)
    throw new CliError(`nodrail.yaml: ${problems.join("; ")}.`);
}

/**
 * For the reviewer: a check about a key runs what the work holds, which
 * agents can edit, so its command's files want a rule that protects them.
 */
export function keyCheckNotes(manifest: string | null): string[] {
  try {
    const checks = declaredChecks.safeParse(
      (parse(manifest ?? "") as { checks?: unknown } | null)?.checks ?? {},
    );
    if (!checks.success) return [];
    return Object.entries(checks.data).flatMap(([name, check]) =>
      check.subject === "none"
        ? [
            `check ${name} (subject: none) is about the run's key, not the code: it runs \`${check.command.join(" ")}\` from a copy of the work, which agents can edit. Protect the files it runs with a rule, or keep it to a command outside the repository.`,
          ]
        : [],
    );
  } catch {
    return [];
  }
}
