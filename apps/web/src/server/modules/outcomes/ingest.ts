import "server-only";
import { randomUUID } from "node:crypto";
import { onlyShared } from "@/server/modules/keys";
import { fingerprint } from "@nodrail/sdk/protocol";
import { TOKEN_CLOCK_SKEW_SECONDS } from "@/contracts/v1/evidence";
import {
  prOutcomeInput,
  type PrOutcomeInput,
  type PrOutcomeStoredDto,
} from "@/contracts/v1/outcomes";
import { asSystem } from "@/server/db/context";
import {
  checkAudience,
  trustedVerifiers,
  UNSUPPORTED_EVENTS,
  useToken,
} from "@/server/modules/evidence/ingest";
import {
  githubActionsKeys,
  verifyActionsToken,
  type KeySource,
} from "@/server/modules/evidence/oidc";
import { runRefOf } from "@/server/modules/usage/sessions";
import { OutcomeError } from "./errors";

/**
 * `POST /api/v1/outcomes`: what happened to merged pull requests, from a
 * CI job, authenticated by its GitHub Actions OIDC token as evidence is.
 *
 * - The workspace comes from the token's audience, the repository's id and
 *   name from the token (the body must say the same), and the verifier from
 *   the token's repository and exact workflow: one an admin let send
 *   outcomes, on a ref it allows, for the environment named.
 * - Each token is used once, bound to its body (`evidence_token_uses`): the
 *   same body again is a retry, another one a replay.
 * - Each PR is kept once per environment. A later observation replaces it
 *   only when it was observed later, so a re-run or an older job can't
 *   undo a newer count.
 * - The run is the key `runKey()` gives the PR's branch in a clone of the
 *   repository, `github.com/<owner>/<name>/<head branch>`, and its hash.
 * - Its keys are what the head branch gives the `branch:` sources of the
 *   keys the environment's live policy declares `share: cloud`, as a run
 *   on that branch reads them: none by default, and `{}` with none.
 */

/** GitHub Actions' tokens are only ever for repositories on github.com. */
const GITHUB_HOST = "github.com";
/** Run keys are at most this long, as `runKey()` cuts them. */
const MAX_RUN_KEY = 200;

/** The run that worked on a PR's head branch, as a clone's `runKey()` names it. */
export const outcomeRunKey = (repository: string, headBranch: string) =>
  `${GITHUB_HOST}/${repository}/${headBranch}`.slice(0, MAX_RUN_KEY);

/** The body, read, with nothing observed in the future. */
function readBody(rawBody: unknown, now: number): PrOutcomeInput {
  const parsed = prOutcomeInput.safeParse(rawBody);
  if (!parsed.success) throw new OutcomeError("invalid-input");
  const latest = (now + TOKEN_CLOCK_SKEW_SECONDS) * 1000;
  if (parsed.data.outcomes.some((o) => Date.parse(o.observed_at) > latest))
    throw new OutcomeError("invalid-input");
  return parsed.data;
}

/** Each outcome as a row: the PR, then the columns a newer one replaces. */
const ITEM_COLUMNS = `pr_number integer, head_branch text, base_branch text,
  merge_sha text, merged_at timestamptz, merged_unmodified boolean,
  reverted boolean, reverted_at timestamptz, lines_added integer,
  lines_removed integer, churn_window_days integer, churned_lines integer,
  run_key text, run_ref text, observed_at timestamptz, keys jsonb`;

/** What a newer observation replaces, in ITEM_COLUMNS' order after the first two. */
const REPLACED = [
  "verifier_id",
  "repository",
  "head_branch",
  "base_branch",
  "merge_sha",
  "merged_at",
  "merged_unmodified",
  "reverted",
  "reverted_at",
  "lines_added",
  "lines_removed",
  "churn_window_days",
  "churned_lines",
  "run_key",
  "run_ref",
  "observed_at",
  "keys",
];

/** Checks the token and the body, then keeps each PR's newest observation. */
export async function ingestOutcomes(
  token: string,
  rawBody: unknown,
  keys: KeySource = githubActionsKeys,
  now = Math.floor(Date.now() / 1000),
): Promise<PrOutcomeStoredDto> {
  const claims = await verifyActionsToken(token, keys, now);
  const body = readBody(rawBody, now);
  checkAudience(claims, body.workspace);
  if (UNSUPPORTED_EVENTS.has(claims.event_name))
    throw new OutcomeError("event-unsupported");
  if (
    body.repository_id !== claims.repository_id ||
    body.repository !== claims.repository
  )
    throw new OutcomeError("repository-mismatch");
  const bodyDigest = fingerprint(body);

  return asSystem(body.workspace, async (scope) => {
    const { verifiers, environmentId } = await trustedVerifiers(
      scope,
      claims,
      body.environment,
      {
        test: (verifier) => verifier.accepts_outcomes,
        refusal: () => new OutcomeError("outcomes-not-accepted"),
      },
    );
    const verifier = verifiers[0]!;
    await useToken(scope, {
      verifierId: verifier.id,
      jti: claims.jti,
      bodyDigest,
      eventId: randomUUID(),
      expiresAt: claims.exp,
    });
    // The keys the job read from each head branch: only names the live
    // policy shares are kept. The control plane runs no team's expression.
    const items = await Promise.all(
      body.outcomes.map(async (o) => {
        const runKey = outcomeRunKey(claims.repository, o.head_branch);
        return {
          ...o,
          run_key: runKey,
          run_ref: runRefOf(runKey),
          keys: await onlyShared({ ...scope, environmentId }, o.keys),
        };
      }),
    );
    const stored: unknown[] = await scope.manager.query(
      `INSERT INTO nodrail.pr_outcomes
         (workspace_id, environment_id, verifier_id, repository_id, repository,
          pr_number, ${REPLACED.slice(2).join(", ")})
       SELECT $1, $2, $3, $4, $5, x.*
       FROM jsonb_to_recordset($6::jsonb) AS x(${ITEM_COLUMNS})
       ON CONFLICT ON CONSTRAINT pr_outcomes_once DO UPDATE SET
         ${REPLACED.map((column) => `${column} = EXCLUDED.${column}`).join(", ")},
         received_at = clock_timestamp()
       WHERE pr_outcomes.observed_at < EXCLUDED.observed_at
       RETURNING id`,
      [
        scope.workspaceId,
        environmentId,
        verifier.id,
        claims.repository_id,
        claims.repository,
        JSON.stringify(items),
      ],
    );
    return { stored: stored.length, ignored: items.length - stored.length };
  });
}
