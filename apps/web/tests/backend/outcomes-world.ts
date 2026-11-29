// PR outcomes as a CI job sends them (M3), for the tests that need some:
// one merged PR's counts, a workspace with a verifier allowed to send them,
// and a submission signed by the local test issuer.
import { randomBytes } from "node:crypto";
import type { PrOutcomeItem } from "@/contracts/v1/outcomes";
import { withWorkspace } from "@/server/db/context";
import {
  createVerifier,
  updateVerifier,
} from "@/server/modules/evidence/verifiers";
import { ingestOutcomes } from "@/server/modules/outcomes/ingest";
import {
  actionsClaims,
  jwt,
  REPOSITORY,
  REPOSITORY_ID,
  WORKFLOW,
  type useIssuer,
} from "./oidc-issuer";
import { createWorkspace, type TestWorkspace } from "./world";

export const DAY = 86_400_000;
export const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
export const hex = (bytes: number) => randomBytes(bytes).toString("hex");

/** One merged PR as the job computed it; settled and survived unless said. */
export const pr = (
  number: number,
  overrides: Partial<PrOutcomeItem> = {},
): PrOutcomeItem => ({
  pr_number: number,
  head_branch: `feat-${number}`,
  base_branch: "main",
  merge_sha: hex(20),
  merged_at: ago(10 * DAY),
  merged_unmodified: true,
  reverted: false,
  reverted_at: null,
  lines_added: 100,
  lines_removed: 4,
  churn_window_days: 7,
  churned_lines: 10,
  observed_at: ago(1000),
  ...overrides,
});

export const bodyFor = (
  w: TestWorkspace,
  outcomes: PrOutcomeItem[],
  overrides: Record<string, unknown> = {},
) => ({
  workspace: w.id,
  environment: "development",
  repository_id: REPOSITORY_ID,
  repository: REPOSITORY,
  outcomes,
  ...overrides,
});

/** Submits outcomes signed by this issuer, as a CI job would. */
export const submitter =
  (issuer: ReturnType<typeof useIssuer>) =>
  (
    w: TestWorkspace,
    outcomes: PrOutcomeItem[],
    claims: Record<string, unknown> = {},
    body: Record<string, unknown> = {},
  ) =>
    ingestOutcomes(
      jwt(actionsClaims(w.id, claims)),
      bodyFor(w, outcomes, body),
      issuer.keys,
    );

/** A workspace with a verifier for the outcomes workflow, accepting them unless said. */
export async function trusted(accepts = true, refs = ["refs/heads/main"]) {
  const w = await createWorkspace();
  const verifier = await withWorkspace(w.owner, w.id, (context) =>
    createVerifier(context, {
      name: "github-actions",
      repository_id: REPOSITORY_ID,
      repository: REPOSITORY,
      job_workflow_ref: WORKFLOW,
      allowed_refs: refs,
      environments: ["development"],
    }),
  );
  if (accepts)
    await withWorkspace(w.owner, w.id, (context) =>
      updateVerifier(context, verifier.id, { accepts_outcomes: true }),
    );
  return { w, verifier };
}
