import "server-only";
import { spendToken } from "@/server/modules/evidence/ci-token";
import { createHash } from "node:crypto";
import type { EntityManager } from "typeorm";
import {
  actionsLifecycleInput,
  LIFECYCLE_PAST_DAYS,
  LIFECYCLE_SKEW_SECONDS,
  runtimeLifecycleInput,
  type ActionsLifecycleInput,
  type LifecycleEvent,
  type LifecycleStoredDto,
  type WorkflowEvent,
} from "@/contracts/v1/job-lifecycle";
import type { GithubResult, OutcomeBasis } from "@/contracts/v1/job-runs";
import {
  AppError,
  asSystem,
  parseInput,
  type RuntimeContext,
} from "@/server/db/context";
import { checkAudience } from "@/server/modules/evidence/ingest";
import {
  githubActionsKeys,
  verifyActionsToken,
  type ActionsClaims,
  type KeySource,
} from "@/server/modules/evidence/oidc";
import { enterRun } from "@/server/modules/runs/steps";
import { touch } from "@/server/modules/runtime/touch";
import {
  enqueueEvent,
  webhooksQueued,
} from "@/server/notifications/webhook-events";
import { LifecycleError } from "./errors";

/**
 * A job's attempt starting or ending (J3), from either reporter:
 *
 * - A connected host (`POST /runtime/runs/lifecycle`, its credential):
 *   the run is its installation's, made on first use as a step makes it,
 *   with the keys it shares.
 * - A job's workflow (`POST /runs/lifecycle`, its GitHub Actions OIDC
 *   token): the workspace from the token's audience, the verifier from its
 *   repository and exact workflow, which must be the job's own
 *   (`nodrail-job-<job>.yml`) and one an admin let send job runs. Each
 *   token is used once, bound to its body. The GitHub run is the token's.
 *
 * The same event again is the same row and the same answer. An attempt's
 * first end is final: another end, or the same attempt from another GitHub
 * run, is refused. An event's own time must be within the last
 * LIFECYCLE_PAST_DAYS and no later than now (with clock skew).
 */

/** Whether the event's times are ones a runner could have sent now. */
function timely(
  event: { at: string } & (
    { event: "started"; deadline: string } | { event: "finished" }
  ),
  now: number,
) {
  const at = Date.parse(event.at);
  const latest = (now + LIFECYCLE_SKEW_SECONDS) * 1000;
  const earliest = (now - LIFECYCLE_PAST_DAYS * 86_400) * 1000;
  if (at > latest || at < earliest) return false;
  if (event.event !== "started") return true;
  const deadline = Date.parse(event.deadline);
  return deadline >= at && deadline - at <= 2 * 86_400_000;
}

type Reporter =
  | { installationId: string }
  | {
      verifierId: string;
      github: { repository: string; runId: string; runAttempt: number };
    };

/** The reporter's columns: installation, verifier, and the GitHub run. */
function reporterColumns(reporter: Reporter) {
  if ("installationId" in reporter)
    return [reporter.installationId, null, null, null, null] as const;
  const { github } = reporter;
  return [
    null,
    reporter.verifierId,
    github.repository,
    github.runId,
    github.runAttempt,
  ] as const;
}

/** What the event says: its start and deadline, or its end, outcome and exit code. */
const eventColumns = (event: LifecycleEvent) =>
  event.event === "started"
    ? [event.at, event.deadline, null, null, null]
    : [null, null, event.at, event.outcome, event.exit_code];

/** The attempt as kept, after this event: what its webhook events read. */
type KeptAttempt = {
  id: string;
  job: string;
  trigger: string;
  runner: string;
  attempt: number;
  outcome: string | null;
  exit_code: number | null;
  started_at: Date | null;
  finished_at: Date | null;
  github_repository: string | null;
  github_run_id: string | null;
};

/**
 * Keeps the attempt, or fills in what the other event says; null when the
 * kept one disagrees: another job, trigger or runner, another GitHub run,
 * or another end.
 */
async function keepAttempt(
  manager: EntityManager,
  where: { workspaceId: string; environmentId: string; runKey: string },
  reporter: Reporter,
  attempt: { event: LifecycleEvent; basis?: OutcomeBasis },
) {
  const { event } = attempt;
  const [installation, verifier, ...github] = reporterColumns(reporter);
  const [kept]: KeptAttempt[] = await manager.query(
    `INSERT INTO nodrail.run_attempts AS kept
       (workspace_id, environment_id, run_key, installation_id, verifier_id,
        reporter_id, job, trigger, runner, invocation, attempt, started_at,
        deadline_at, finished_at, outcome, exit_code, github_repository,
        github_run_id, github_run_attempt, outcome_basis, inputs)
     VALUES ($1, $2, $3, $4::uuid, $5::uuid, COALESCE($4::uuid, $5::uuid),
             $6, $7, $8, $9, $10, $11::timestamptz, $12::timestamptz,
             $13::timestamptz, $14, $15::integer, $16, $17, $18::integer, $19,
             $20::jsonb)
     ON CONFLICT ON CONSTRAINT run_attempts_once DO UPDATE SET
       started_at = COALESCE(kept.started_at, EXCLUDED.started_at),
       inputs = COALESCE(kept.inputs, EXCLUDED.inputs),
       deadline_at = COALESCE(kept.deadline_at, EXCLUDED.deadline_at),
       finished_at = COALESCE(kept.finished_at, EXCLUDED.finished_at),
       outcome = COALESCE(kept.outcome, EXCLUDED.outcome),
       exit_code = CASE WHEN kept.finished_at IS NULL
                   THEN EXCLUDED.exit_code ELSE kept.exit_code END,
       outcome_basis = COALESCE(kept.outcome_basis, EXCLUDED.outcome_basis)
     WHERE kept.job = EXCLUDED.job AND kept.trigger = EXCLUDED.trigger
       AND kept.runner = EXCLUDED.runner
       AND kept.github_run_id IS NOT DISTINCT FROM EXCLUDED.github_run_id
       AND kept.github_run_attempt IS NOT DISTINCT FROM EXCLUDED.github_run_attempt
       AND (kept.outcome IS NULL OR EXCLUDED.outcome IS NULL
            OR (kept.outcome = EXCLUDED.outcome
                AND kept.exit_code IS NOT DISTINCT FROM EXCLUDED.exit_code))
     RETURNING id, job, trigger, runner, attempt, outcome, exit_code,
               started_at, finished_at, github_repository, github_run_id`,
    [
      where.workspaceId,
      where.environmentId,
      where.runKey,
      installation,
      verifier,
      event.job,
      event.trigger,
      event.runner,
      event.invocation,
      event.attempt,
      ...eventColumns(event),
      ...github,
      event.event === "started" ? null : (attempt.basis ?? "runner"),
      event.event === "started" && event.inputs?.length
        ? JSON.stringify(event.inputs)
        : null,
    ],
  );
  return kept ?? null;
}

/**
 * An attempt that has ended is a `job.attempt.finished` event, queued for
 * the webhooks that want it in this transaction. Its id makes it one
 * event: the same end reported again queues nothing more.
 */
function attemptFinished(
  scope: { manager: EntityManager; workspaceId: string },
  where: { environmentId: string; runKey: string },
  kept: KeptAttempt,
) {
  if (!kept.finished_at || !kept.outcome) return;
  return enqueueEvent(scope, {
    type: "job.attempt.finished",
    environmentId: where.environmentId,
    dedupe: kept.id,
    facts: {
      job: kept.job,
      trigger: kept.trigger,
      runner: kept.runner,
      attempt: kept.attempt,
      outcome: kept.outcome,
      exit_code: kept.exit_code,
      started_at: kept.started_at?.toISOString() ?? null,
      finished_at: kept.finished_at.toISOString(),
      github_repository: kept.github_repository,
      github_run_id: kept.github_run_id,
      run: where.runKey,
    },
  });
}

/** A connected host's event: its run, made on first use, and the attempt. */
export async function recordLifecycle(
  context: RuntimeContext,
  rawInput: unknown,
  now = Math.floor(Date.now() / 1000),
): Promise<LifecycleStoredDto> {
  const input = parseInput(runtimeLifecycleInput, rawInput);
  if (!timely(input.lifecycle, now)) throw new AppError("INVALID_INPUT");
  await touch(context);
  // Only so the run shows, with its keys, before its host reports anything.
  await enterRun(context, input.run, false);
  const where = {
    workspaceId: context.workspaceId,
    environmentId: context.environmentId,
    runKey: input.run.key,
  };
  const kept = await keepAttempt(
    context.manager,
    where,
    { installationId: context.installationId },
    { event: input.lifecycle },
  );
  if (!kept) throw new AppError("IDEMPOTENCY_CONFLICT");
  await attemptFinished(context, where, kept);
  return { recorded: true };
}

/** The body, read, with its times ones a runner could send now. */
function readBody(rawBody: unknown, now: number): ActionsLifecycleInput {
  const parsed = actionsLifecycleInput.safeParse(rawBody);
  if (!parsed.success || !timely(parsed.data.lifecycle, now))
    throw new LifecycleError("invalid-input");
  return parsed.data;
}

/**
 * Whether the token's workflow is the job's own, as `nodrail apply` writes
 * it: `<owner>/<name>/.github/workflows/nodrail-job-<job>.yml@<ref>`. A
 * workflow speaks for its own job only.
 */
export const jobsWorkflow = (claims: ActionsClaims, job: string) =>
  claims.job_workflow_ref.startsWith(
    `${claims.repository}/.github/workflows/nodrail-job-${job}.yml@`,
  );

/**
 * The outcomes a job's own report may name for each GitHub result. GitHub's
 * result is the authority: the job that ran the agent could have written
 * any outcome, so one is kept only when it fits the result; else the
 * result's own outcome stands (the first).
 */
const FITS: Record<GithubResult, readonly WorkflowOutcome[]> = {
  success: ["succeeded"],
  failure: ["failed", "timed_out", "refused", "not_started"],
  cancelled: ["stopped", "timed_out"],
  skipped: ["not_started"],
};

type WorkflowOutcome = NonNullable<
  Extract<WorkflowEvent, { event: "finished" }>["outcome"]
>;

/** How a workflow's attempt ended, and whom that is from. */
export function workflowOutcome(
  event: Extract<WorkflowEvent, { event: "finished" }>,
) {
  const fits = FITS[event.result];
  const exitFits =
    event.exit_code === undefined ||
    event.exit_code === null ||
    (event.outcome === "succeeded") === (event.exit_code === 0);
  if (event.outcome && fits.includes(event.outcome) && exitFits)
    return {
      outcome: event.outcome,
      exitCode: event.exit_code ?? null,
      basis: "hint" as const,
    };
  return { outcome: fits[0]!, exitCode: null, basis: "github" as const };
}

/** The one invocation a GitHub run attempt is: from the token, never the body. */
export const workflowInvocation = (claims: ActionsClaims) =>
  createHash("sha256")
    .update(`${claims.repository}/${claims.run_id}/${claims.run_attempt}`)
    .digest("hex")
    .slice(0, 8);

/** The workflow's event as an attempt: one per GitHub run attempt. */
function asAttempt(claims: ActionsClaims, event: WorkflowEvent) {
  const common = {
    job: event.job,
    trigger: event.trigger,
    runner: "github-actions" as const,
    invocation: workflowInvocation(claims),
    attempt: 1,
    at: event.at,
  };
  if (event.event === "started")
    return {
      attempt: {
        ...common,
        event: "started" as const,
        deadline: event.deadline,
      },
      basis: undefined,
    };
  const ended = workflowOutcome(event);
  return {
    attempt: {
      ...common,
      event: "finished" as const,
      outcome: ended.outcome,
      exit_code: ended.exitCode,
    },
    basis: ended.basis,
  };
}

/** A job workflow's event, checked as evidence checks its token and verifier. */
export async function ingestLifecycle(
  token: string,
  rawBody: unknown,
  keys: KeySource = githubActionsKeys,
  {
    now = Math.floor(Date.now() / 1000),
    onQueued,
  }: {
    now?: number;
    /** Called when the end queued webhook deliveries, to send after commit. */
    onQueued?: () => void;
  } = {},
): Promise<LifecycleStoredDto> {
  const claims = await verifyActionsToken(token, keys, now);
  const body = readBody(rawBody, now);
  checkAudience(claims, body.workspace);
  if (!jobsWorkflow(claims, body.lifecycle.job))
    throw new LifecycleError("workflow-mismatch");
  return asSystem(body.workspace, async (scope) => {
    const { verifier, environmentId } = await spendToken(scope, claims, body, {
      runs: true,
      test: (verifier) => verifier.accepts_runs,
      refusal: () => new LifecycleError("runs-not-accepted"),
    });
    const where = {
      workspaceId: scope.workspaceId,
      environmentId,
      runKey: body.run.key,
    };
    const { attempt, basis } = asAttempt(claims, body.lifecycle);
    const kept = await keepAttempt(
      scope.manager,
      where,
      {
        verifierId: verifier.id,
        github: {
          repository: claims.repository,
          runId: claims.run_id,
          runAttempt: Number(claims.run_attempt),
        },
      },
      { event: attempt, basis },
    );
    if (!kept) throw new LifecycleError("run-mismatch");
    await attemptFinished(scope, where, kept);
    if (webhooksQueued(scope)) onQueued?.();
    // The run, when its host has reported, shows the workflow's activity.
    await scope.manager.query(
      `UPDATE nodrail.runs SET last_activity_at = clock_timestamp()
       WHERE workspace_id = $1 AND environment_id = $2 AND key = $3`,
      [where.workspaceId, where.environmentId, where.runKey],
    );
    return { recorded: true };
  });
}
