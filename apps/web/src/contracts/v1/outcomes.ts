import { keyValues } from "@nodrail/sdk";
import { z } from "zod";
import type { ReportWindow } from "./reports";
import type { KeyBreakdown } from "./keys";

/**
 * PR outcomes (M3): what happened to each merged pull request, as a CI job
 * computed it with git and sent it to `POST /api/v1/outcomes` with its
 * GitHub Actions OIDC token, and the reads that put measured cost next to
 * it. Counts and states only: no line of code, title, message or author
 * ever travels, and the repository's name and id come from the token.
 */

// ── Limits ─────────────────────────────────────────────────────────────────

/** Outcomes one submission may carry. */
export const MAX_OUTCOMES_PER_SUBMISSION = 100;
/** A submitted body; past it the server answers 413. */
export const MAX_OUTCOME_BODY_BYTES = 64 * 1024;
/** Days after the merge in which a changed added line counts as churn. */
export const CHURN_WINDOW_DAYS = { min: 1, max: 90, default: 7 } as const;
/**
 * A PR survives when it was not reverted and at most this share of its added
 * lines changed again within the churn window.
 */
export const SURVIVING_CHURN_SHARE = 0.5;

const MAX_INT = 2_147_483_647;
const count = z.number().int().min(0).max(MAX_INT);

// ── Submission ─────────────────────────────────────────────────────────────

/** What git never allows in a branch name, beside spaces and control characters. */
const REF_FORBIDDEN = "~^:?*[\\";

/** Whether git would take this as a branch name, as far as its characters go. */
function refCharacters(name: string) {
  for (let at = 0; at < name.length; at += 1) {
    const code = name.charCodeAt(at);
    if (code <= 0x20 || code === 0x7f || REF_FORBIDDEN.includes(name[at]!))
      return false;
  }
  return true;
}

/** A branch name as git allows it: no spaces, control characters or `~^:?*[\`. */
export const branchName = z
  .string()
  .min(1)
  .max(200)
  .refine(refCharacters, "a branch name");

const instant = z.iso.datetime({ offset: true });

/** One merged PR, as the job observed it at `observed_at`. */
export const prOutcomeItem = z
  .object({
    pr_number: z.number().int().min(1).max(MAX_INT),
    head_branch: branchName,
    base_branch: branchName,
    merge_sha: z.string().regex(/^[0-9a-f]{40}$/),
    merged_at: instant,
    /** The merge's tree is the PR head merged onto its base, nothing added. */
    merged_unmodified: z.boolean(),
    reverted: z.boolean(),
    reverted_at: instant.nullable(),
    lines_added: count,
    lines_removed: count,
    churn_window_days: z
      .number()
      .int()
      .min(CHURN_WINDOW_DAYS.min)
      .max(CHURN_WINDOW_DAYS.max)
      .default(CHURN_WINDOW_DAYS.default),
    /** Added lines changed again within the window; null until it passed. */
    churned_lines: count.nullable(),
    observed_at: instant,
    /**
     * The values its head branch gives the keys the repository declares
     * `share: cloud`, read by the job (never here): names the environment's
     * live policy doesn't share are dropped.
     */
    keys: keyValues.optional(),
  })
  .strict()
  .superRefine((item, context) => {
    const issue = (path: string, message: string) =>
      context.addIssue({ code: "custom", path: [path], message });
    if (item.reverted_at !== null && !item.reverted)
      issue("reverted_at", "only a reverted PR has a revert time");
    if (item.churned_lines !== null && item.churned_lines > item.lines_added)
      issue("churned_lines", "at most the lines added");
    if (Date.parse(item.observed_at) < Date.parse(item.merged_at))
      issue("observed_at", "observed after the merge");
  });
export type PrOutcomeItem = z.infer<typeof prOutcomeItem>;

/**
 * What a CI job sends, with `Authorization: Bearer <GitHub OIDC JWT>`. The
 * token's `aud` names the workspace (`<origin>/w/<workspace>`), and its
 * `repository_id` and `repository` must be the body's.
 */
export const prOutcomeInput = z
  .object({
    workspace: z.uuid(),
    environment: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    repository_id: z.string().regex(/^[1-9][0-9]{0,19}$/),
    repository: z
      .string()
      .regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/),
    outcomes: z
      .array(prOutcomeItem)
      .min(1)
      .max(MAX_OUTCOMES_PER_SUBMISSION)
      .refine(
        (items) => new Set(items.map((i) => i.pr_number)).size === items.length,
        "each PR once",
      ),
  })
  .strict();
export type PrOutcomeInput = z.infer<typeof prOutcomeInput>;

/** Why a submission was refused: one code each, never a value. */
export const outcomeRejections = {
  /** Not JSON, or not the shape above. */
  "invalid-input": 422,
  /** Over {@link MAX_OUTCOME_BODY_BYTES}. */
  "too-large": 413,
  /** No token, a bad signature, another issuer, expired or too old. */
  "token-invalid": 401,
  /** The token's `aud` isn't this deployment's URL for the body's workspace. */
  "audience-mismatch": 403,
  /** No active verifier has the token's repository and exact workflow. */
  "verifier-unknown": 403,
  /**
   * The token is a job workflow's (`nodrail-job-<job>.yml`), or one an
   * active verifier lets send job runs: such a workflow runs an agent, so
   * it vouches for nothing else.
   */
  "job-workflow": 403,
  /** No verifier for that workflow was allowed to send outcomes by an admin. */
  "outcomes-not-accepted": 403,
  /** The run's `ref` doesn't match the verifier's allowed refs. */
  "ref-not-allowed": 403,
  /** The verifier may not submit to that environment. */
  "environment-not-allowed": 403,
  /** A `pull_request` run: its workflow and ref are the PR's, not the default branch's. */
  "event-unsupported": 422,
  /** The body's repository isn't the token's. */
  "repository-mismatch": 422,
  /** This token was already used with another body. */
  "token-replayed": 409,
  /** GitHub's signing keys couldn't be read; try again. */
  "verifier-unavailable": 503,
} as const;
export type OutcomeRejection = keyof typeof outcomeRejections;

/**
 * What a submission answers: outcomes kept (new, or newer than the one
 * held) and outcomes ignored (an older or equal observation of the PR).
 */
export type PrOutcomeStoredDto = { stored: number; ignored: number };

// ── Reads ──────────────────────────────────────────────────────────────────

export const OUTCOME_RANGES = ["7d", "30d", "90d"] as const;
export type OutcomeRange = (typeof OUTCOME_RANGES)[number];
/** The outcome range that covers an Insights window, day for day. */
export const outcomeRangeFor = (days: ReportWindow): OutcomeRange => `${days}d`;

/** The built-in breakdowns; any declared key is one too (`key.<name>`). */
export const OUTCOME_BREAKDOWNS = [
  "agent",
  "person",
  "project",
  "model",
] as const;
export type OutcomeBreakdown =
  (typeof OUTCOME_BREAKDOWNS)[number] | KeyBreakdown;

/** One merged PR with the measured cost of the run that made it. */
export type PrOutcomeDto = {
  repository: string;
  prNumber: number;
  headBranch: string;
  /** What its head branch gives the environment's declared, shared keys. */
  keys: Record<string, string>;
  mergedAt: string;
  mergedUnmodified: boolean;
  reverted: boolean;
  churnedLines: number | null;
  linesAdded: number;
  /** Measured by agent telemetry for the run, up to the merge; null when none. */
  costUsd: string | null;
  /**
   * Not reverted, and its churn window passed with at most half its added
   * lines changed again. False while the window is still open.
   */
  survived: boolean;
};

export type PrOutcomeListDto = {
  range: OutcomeRange;
  /** Newest merge first. */
  outcomes: PrOutcomeDto[];
};

export type OutcomeInsightRowDto = {
  key: string;
  label: string;
  /**
   * Runs this key's measured usage worked on in the window, by their run
   * key's hash, leaving out the base branch of every repository that sends
   * outcomes (work on the default branch merges no PR).
   */
  runs: number;
  /** Of those runs, the share whose branch had a PR merged in the window; null with none. */
  mergeRate: number | null;
  /** Merged PRs this key's measured usage worked on. */
  merged: number;
  mergedUnmodified: number;
  reverted: number;
  /** Merged PRs that survived (see {@link PrOutcomeDto.survived}). */
  surviving: number;
  /** Churned lines over added lines, of PRs whose window passed; null if none. */
  churnRate: number | null;
  /**
   * Measured cost over the merged PRs with a measured cost; null when
   * nothing measured a cost. PRs without one are counted above, not here.
   */
  costPerMergedUsd: string | null;
  /**
   * Measured cost of the PRs whose fate is known (window passed, or
   * reverted) over the PRs with a measured cost that survived; null when
   * none of those survived.
   */
  costPerSurvivingUsd: string | null;
};

/** The window's figures over every PR and run, whatever the breakdown. */
export type OutcomeTotalsDto = Omit<OutcomeInsightRowDto, "key" | "label">;

export type OutcomeInsightsDto = {
  by: OutcomeBreakdown;
  /** The same PRs and runs as the rows, added up once each. */
  totals: OutcomeTotalsDto;
  /**
   * More PRs merged in the window than one read counts: the totals and rows
   * cover the newest of them only.
   */
  truncated: boolean;
  rows: OutcomeInsightRowDto[];
};
