import { Check, Column, Entity, Index, Unique, type Relation } from "typeorm";
import {
  Clock,
  Fk,
  Id,
  Int,
  OptionalText,
  OptionalTime,
  byIssue,
  issueCheck,
  Text,
  Time,
  Uuid,
  inWorkspace,
  schema,
} from "./columns";
import { Environment } from "./entities";
import { EvidenceVerifier } from "./evidence-entities";

/**
 * What happened to a merged pull request (M3), as a CI job computed it with
 * git and sent it with its GitHub Actions OIDC token: counts and states
 * only, never a line of code, a title or a commit message. The run it came
 * from is joined by its key, `<host/owner/name>/<head branch>` as
 * `runKey()` computes it, and by that key's hash.
 */
@Entity({ schema, name: "pr_outcomes" })
@Unique("pr_outcomes_once", [
  "workspaceId",
  "environmentId",
  "repositoryId",
  "prNumber",
])
@Index("pr_outcomes_by_run", ["workspaceId", "environmentId", "runRef"])
@Index("pr_outcomes_by_time", ["workspaceId", "environmentId", "mergedAt"])
@Check(
  "pr_outcomes_repository",
  `"repository_id" ~ '^[1-9][0-9]{0,19}$' AND length("repository") BETWEEN 3 AND 200`,
)
@Check("pr_outcomes_number", `"pr_number" > 0`)
@Check(
  "pr_outcomes_branches",
  `length("head_branch") BETWEEN 1 AND 200 AND length("base_branch") BETWEEN 1 AND 200`,
)
@Check("pr_outcomes_merge_sha", `"merge_sha" ~ '^[0-9a-f]{40}$'`)
@Check("pr_outcomes_reverted", `"reverted" OR "reverted_at" IS NULL`)
@Check(
  "pr_outcomes_lines",
  `"lines_added" >= 0 AND "lines_removed" >= 0 AND ("churned_lines" IS NULL OR "churned_lines" BETWEEN 0 AND "lines_added")`,
)
@Check("pr_outcomes_churn_window", `"churn_window_days" BETWEEN 1 AND 90`)
@Check(
  "pr_outcomes_run",
  `length("run_key") BETWEEN 1 AND 200 AND "run_ref" ~ '^[0-9a-f]{32}$'`,
)
@Check("pr_outcomes_issue_key", issueCheck)
@Index("pr_outcomes_by_issue", ["workspaceId", "issueKey"], byIssue)
export class PrOutcome {
  @Id() id!: string;
  @Uuid() workspaceId!: string;
  @Uuid() environmentId!: string;
  /** The verifier whose workflow sent the latest observation. */
  @Uuid() verifierId!: string;
  /** GitHub's numeric id, from the token. */
  @Text() repositoryId!: string;
  /** `owner/name`, from the token. */
  @Text() repository!: string;
  @Int() prNumber!: number;
  @Text() headBranch!: string;
  @Text() baseBranch!: string;
  @Text() mergeSha!: string;
  @Time() mergedAt!: Date;
  /** The merge's tree is the PR head merged as it was, with nothing added. */
  @Column({ type: "boolean" }) mergedUnmodified!: boolean;
  /** A later commit on the default branch reverts it. */
  @Column({ type: "boolean" }) reverted!: boolean;
  @OptionalTime() revertedAt!: Date | null;
  @Int() linesAdded!: number;
  @Int() linesRemoved!: number;
  @Int({ default: 7 }) churnWindowDays!: number;
  /** Its added lines changed again within the window; null until it passed. */
  @Column({ type: "integer", nullable: true }) churnedLines!: number | null;
  /** `<host/owner/name>/<head branch>`, exactly as `runKey()` computes it. */
  @Text() runKey!: string;
  /** `sha256(run_key)[0:32]`: a local run's `runRef`, a connected run's `key_ref`. */
  @Text() runRef!: string;
  /** The issue its head branch names, by the default pattern; null with none. */
  @OptionalText() issueKey!: string | null;
  /** When the job computed it; only a newer observation replaces it. */
  @Time() observedAt!: Date;
  @Clock() receivedAt!: Date;
  @Fk(() => Environment, inWorkspace("environment_id"))
  environment!: Relation<Environment>;
  @Fk(() => EvidenceVerifier, inWorkspace("verifier_id"))
  verifier!: Relation<EvidenceVerifier>;
}
