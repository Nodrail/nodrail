// What `nodrail plan` says of a job whose inputs read Cloud and the token
// it reads with, which its host doesn't get (jobs/runner.ts withoutToken).
import {
  CLOUD_INPUT_TOKEN,
  readsCloud,
  type ProjectSetup,
} from "@nodrail/sdk/yaml";
import { EVIDENCE_FILE } from "../setup/accountable.ts";

/**
 * A job whose inputs read Cloud keeps NODRAIL_TOKEN from its host unless
 * it lists it under secrets: where the hook asks Cloud about evidence
 * with that token, the job's agent then can't satisfy such a gate.
 */
export function withheldTokenNotes(
  setup: ProjectSetup,
  files: readonly { path: string }[],
) {
  if (!files.some((file) => file.path === EVIDENCE_FILE)) return [];
  return setup.jobs
    .filter(
      (job) =>
        readsCloud(job) && !(job.secrets ?? []).includes(CLOUD_INPUT_TOKEN),
    )
    .map(
      (job) =>
        `Job ${job.name} reads Cloud, so its host doesn't get ${CLOUD_INPUT_TOKEN}, which the hook asks Cloud about evidence with: list ${CLOUD_INPUT_TOKEN} under the job's secrets if its gates read externally verified evidence.`,
    );
}
