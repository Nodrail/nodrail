import { Check, Column, Entity, Index, Unique, type Relation } from "typeorm";
import {
  Clock,
  Fk,
  Id,
  Int,
  OptionalText,
  OptionalTime,
  OptionalUuid,
  Text,
  Uuid,
  inWorkspace,
  schema,
} from "./columns";
import { Environment, Installation } from "./entities";
import { EvidenceVerifier } from "./evidence-entities";

/**
 * One attempt of a declared job (`nodrail job run`), as its runner said
 * it started and ended: by a connected host's credential (its
 * installation), or by a job workflow's GitHub Actions OIDC token (the
 * verifier it matched, and the GitHub run it came from, from the token).
 * Records only: nothing decides on them. Never the brief, the event, the
 * environment or a secret. A run's attempts are found by its key in its
 * environment: an installation's own, and any a verifier sent, since a
 * workflow's run has no installation until its host reports.
 */
@Entity({ schema, name: "run_attempts" })
@Unique("run_attempts_once", [
  "workspaceId",
  "environmentId",
  "reporterId",
  "runKey",
  "invocation",
  "attempt",
])
// A run's attempts, by its key: the runs list's join, and its outcome filter.
@Index("run_attempts_by_run", ["workspaceId", "environmentId", "runKey"])
// A job's runs: the list's job filter, and the job names it offers.
@Index("run_attempts_by_job", ["workspaceId", "environmentId", "job", "runKey"])
// Insights' window, which starts no later than an attempt came.
@Index("run_attempts_by_arrival", [
  "workspaceId",
  "environmentId",
  "receivedAt",
])
@Check("run_attempts_run_key", `length("run_key") BETWEEN 1 AND 200`)
@Check("run_attempts_job", `"job" ~ '^[a-z0-9][a-z0-9-]{0,62}$'`)
@Check("run_attempts_trigger", `"trigger" IN ('manual', 'github', 'schedule')`)
@Check(
  "run_attempts_runner",
  `"runner" IN ('local', 'github-actions', 'command')`,
)
@Check("run_attempts_invocation", `"invocation" ~ '^[0-9a-f]{8}$'`)
@Check("run_attempts_attempt", `"attempt" BETWEEN 1 AND 10`)
@Check(
  "run_attempts_reporter",
  `num_nonnulls("installation_id", "verifier_id") = 1 AND "reporter_id" = COALESCE("installation_id", "verifier_id")`,
)
@Check(
  "run_attempts_event",
  `("started_at" IS NOT NULL OR "finished_at" IS NOT NULL) AND ("deadline_at" IS NULL OR "started_at" IS NOT NULL)`,
)
@Check(
  "run_attempts_outcome",
  `("finished_at" IS NULL) = ("outcome" IS NULL) AND ("exit_code" IS NULL OR "finished_at" IS NOT NULL) AND ("outcome" IS NULL OR "outcome" IN ('succeeded', 'failed', 'timed_out', 'stopped', 'refused', 'not_started'))`,
)
@Check(
  "run_attempts_basis",
  `("outcome" IS NULL) = ("outcome_basis" IS NULL) AND ("outcome_basis" IS NULL OR "outcome_basis" IN ('runner', 'github', 'hint')) AND ("outcome_basis" IS NULL OR ("outcome_basis" = 'runner') = ("verifier_id" IS NULL))`,
)
@Check(
  "run_attempts_github",
  `("github_run_id" IS NULL) = ("github_repository" IS NULL) AND ("github_run_id" IS NULL) = ("github_run_attempt" IS NULL) AND ("github_run_id" IS NULL OR ("verifier_id" IS NOT NULL AND "github_run_id" ~ '^[0-9]{1,20}$' AND "github_run_attempt" BETWEEN 1 AND 99999 AND "github_repository" ~ '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$'))`,
)
@Check(
  "run_attempts_inputs",
  `"inputs" IS NULL OR (jsonb_typeof("inputs") = 'array' AND pg_column_size("inputs") <= 32768 AND "started_at" IS NOT NULL)`,
)
export class JobAttempt {
  @Id() id!: string;
  @Uuid() workspaceId!: string;
  @Uuid() environmentId!: string;
  /** The run's key (`job:<name>:<values>`), as `nodrail job run` named it. */
  @Text() runKey!: string;
  /** The connected host whose credential reported it. */
  @OptionalUuid() installationId!: string | null;
  /** The verifier a job workflow's token matched. */
  @OptionalUuid() verifierId!: string | null;
  /** Whichever of the two reported it: what keeps reporters apart. */
  @Uuid() reporterId!: string;
  @Text() job!: string;
  /** What started it: `manual`, `github` or `schedule`. */
  @Text() trigger!: string;
  /** Where it ran: `local`, `github-actions` or `command`. */
  @Text() runner!: string;
  /** One `nodrail job run`: 8 hex digits. */
  @Text() invocation!: string;
  @Int() attempt!: number;
  @OptionalTime() startedAt!: Date | null;
  /** Past this, nothing runs it: its runner was killed if it didn't end it. */
  @OptionalTime() deadlineAt!: Date | null;
  @OptionalTime() finishedAt!: Date | null;
  @OptionalText() outcome!: string | null;
  @Column({ type: "integer", nullable: true }) exitCode!: number | null;
  /**
   * Who the outcome is from: the host's `nodrail job run` (`runner`); or,
   * from a workflow, GitHub's result for the job that ran the agent
   * (`github`), or the outcome that job reported, kept only when it agrees
   * with GitHub's result (`hint`).
   */
  @OptionalText() outcomeBasis!: string | null;
  /** From the token, never the body: `owner/name`, the run and its attempt. */
  @OptionalText() githubRepository!: string | null;
  @OptionalText() githubRunId!: string | null;
  @Column({ type: "integer", nullable: true }) githubRunAttempt!: number | null;
  @Clock() receivedAt!: Date;
  /**
   * What the attempt's inputs read, from its start (`run.inputs`): each
   * input's saved query, digest, source and count, and the steps it
   * showed by run ref and step id. Never a value.
   */
  @Column({ type: "jsonb", nullable: true }) inputs!: object[] | null;
  /** One reporter: the host's installation, or the job workflow's verifier. */
  @Fk(() => EvidenceVerifier, inWorkspace("verifier_id"), { nullable: true })
  verifier!: Relation<EvidenceVerifier> | null;
  @Fk(() => Installation, inWorkspace("installation_id"), { nullable: true })
  installation!: Relation<Installation> | null;
  @Fk(() => Environment, inWorkspace("environment_id"))
  environment!: Relation<Environment>;
}
