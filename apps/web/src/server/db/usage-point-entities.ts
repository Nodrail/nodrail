import { Check, Column, Entity, Index, Unique, type Relation } from "typeorm";
import type { CostSource } from "@/contracts/v1/usage";
import {
  Clock,
  Fk,
  Id,
  OptionalText,
  OptionalUuid,
  Text,
  Time,
  Uuid,
  inWorkspace,
  member,
  schema,
  byIssue,
  issueCheck,
} from "./columns";
import {
  Agent,
  Environment,
  Installation,
  WorkspaceMembership,
} from "./entities";

/**
 * Where a session's records belong: the environment, and the installation
 * and person when the credential named them. Not a table itself.
 */
abstract class Placed {
  @Id() id!: string;
  @Uuid() workspaceId!: string;
  @Uuid() environmentId!: string;
  /** From a machine credential (`ndr_`). */
  @OptionalUuid() installationId!: string | null;
  /** The person: a personal token's, or the installation's enrolled owner. */
  @OptionalUuid() userId!: string | null;
  @OptionalUuid() projectId!: string | null;
  @Fk(() => Environment, inWorkspace("environment_id"))
  environment!: Relation<Environment>;
  @Fk(() => Installation, inWorkspace("installation_id"), { nullable: true })
  installation!: Relation<Installation> | null;
  @Fk(() => WorkspaceMembership, member("user_id"), { nullable: true })
  person!: Relation<WorkspaceMembership> | null;
}

/**
 * Measured usage: what the agents' own telemetry (Claude Code's metrics and
 * events, Codex's events) said a session spent, one row per kept data point
 * and measure. Only the allow-listed attributes become columns; nothing a
 * person or agent wrote is ever kept. The session is hashed, and the run it
 * belongs to joins through `run_sessions`.
 */
@Entity({ schema, name: "usage_points" })
@Unique("usage_points_once", ["workspaceId", "pointKey"])
@Index("usage_points_by_run", ["workspaceId", "environmentId", "runRef"])
@Index("usage_points_by_session", [
  "workspaceId",
  "environmentId",
  "sessionRef",
])
@Index("usage_points_by_time", ["workspaceId", "environmentId", "windowEnd"])
@Index("usage_points_by_person", ["workspaceId", "userId", "windowEnd"])
@Check("usage_points_session", `"session_ref" ~ '^[0-9a-f]{32}$'`)
@Check("usage_points_run", `"run_ref" IS NULL OR "run_ref" ~ '^[0-9a-f]{32}$'`)
@Check("usage_points_host", `"host" IN ('claude-code', 'codex')`)
@Check("usage_points_signal", `"signal" IN ('metric', 'log')`)
@Check(
  "usage_points_source",
  `"source" IN ('claude_code.cost.usage', 'claude_code.token.usage', 'claude_code.api_request', 'codex.sse_event')`,
)
@Check(
  "usage_points_model",
  `"model" IS NULL OR "model" ~ '^[A-Za-z0-9._:/@\\[\\]-]{1,100}$'`,
)
@Check(
  "usage_points_agent_scope",
  `"agent_scope" IS NULL OR "agent_scope" IN ('main', 'subagent', 'auxiliary')`,
)
@Check(
  "usage_points_agent_name",
  `"agent_name" IS NULL OR "agent_name" ~ '^[a-z0-9][a-z0-9_:-]{0,62}$'`,
)
@Check(
  "usage_points_token_type",
  `"token_type" IS NULL OR "token_type" IN ('input', 'output', 'cacheRead', 'cacheCreation')`,
)
@Check("usage_points_tokens", `"tokens" IS NULL OR "tokens" >= 0`)
@Check("usage_points_cost", `"cost_usd" IS NULL OR "cost_usd" >= 0`)
@Check(
  "usage_points_measure",
  `("tokens" IS NULL) <> ("cost_usd" IS NULL) AND ("token_type" IS NULL) = ("tokens" IS NULL)`,
)
@Check(
  "usage_points_temporality",
  `"temporality" IN ('delta', 'cumulative', 'event')`,
)
@Check("usage_points_window", `"window_end" >= "window_start"`)
@Check("usage_points_grew", `"grew_at" BETWEEN "window_start" AND "window_end"`)
@Check("usage_points_key", `"point_key" ~ '^[0-9a-f]{64}$'`)
@Check(
  "usage_points_cost_source",
  `"cost_source" IN ('reported', 'estimated', 'unpriced', 'unpriced_historic') AND ("cost_source" <> 'estimated' OR "cost_usd" IS NOT NULL) AND ("cost_source" NOT IN ('unpriced', 'unpriced_historic') OR "tokens" IS NOT NULL)`,
)
export class UsagePoint extends Placed {
  /** From a machine credential (`ndr_`), with its installation. */
  @OptionalUuid() agentId!: string | null;
  @Text() sessionRef!: string;
  /** The run the session worked in, once `run_sessions` says which. */
  @OptionalText() runRef!: string | null;
  @Text() host!: "claude-code" | "codex";
  @Text() signal!: "metric" | "log";
  @Text() source!: string;
  @OptionalText() model!: string | null;
  @OptionalText() agentScope!: "main" | "subagent" | "auxiliary" | null;
  @OptionalText() agentName!: string | null;
  @OptionalText() tokenType!: string | null;
  /** Read as text: bigint. */
  @Column({ type: "bigint", nullable: true }) tokens!: string | null;
  /** Read as text, a decimal. */
  @Column({ type: "numeric", precision: 20, scale: 10, nullable: true })
  costUsd!: string | null;
  /**
   * `estimated` when Nodrail estimated the cost from the tokens at the
   * model's list price (prices.ts); `unpriced` on a token count whose
   * request got no cost at all; `unpriced_historic` on Codex's token counts
   * kept before estimates, which never hold a budget; `reported` for
   * anything else the telemetry said itself.
   */
  @Text({ default: "reported" }) costSource!: CostSource;
  @Text() temporality!: "delta" | "cumulative" | "event";
  @Time() windowStart!: Date;
  @Time() windowEnd!: Date;
  /**
   * When the measure last grew: the window's end for a delta point or an
   * event; for a cumulative total, the end of the export that last raised
   * it (a re-export of the same total moves `windowEnd`, not this).
   */
  @Time() grewAt!: Date;
  @Text() pointKey!: string;
  @Clock() receivedAt!: Date;
  @Fk(() => Agent, inWorkspace("agent_id"), { nullable: true })
  agent!: Relation<Agent> | null;
}

/**
 * Which session worked in which run, by their hashes: what joins a
 * session's measured usage to a run. Noted by the connected access check
 * and by a local run's reported events.
 */
@Entity({ schema, name: "run_sessions" })
@Unique("run_sessions_once", [
  "workspaceId",
  "environmentId",
  "sessionRef",
  "runRef",
])
@Index("run_sessions_by_session", [
  "workspaceId",
  "environmentId",
  "sessionRef",
])
@Index("run_sessions_by_run", ["workspaceId", "environmentId", "runRef"])
@Check("run_sessions_session", `"session_ref" ~ '^[0-9a-f]{32}$'`)
@Check("run_sessions_run", `"run_ref" ~ '^[0-9a-f]{32}$'`)
@Check("run_sessions_seen", `"last_seen_at" >= "first_seen_at"`)
@Check("run_sessions_issue_key", issueCheck)
@Index("run_sessions_by_issue", ["workspaceId", "issueKey"], byIssue)
export class RunSession extends Placed {
  @Text() runRef!: string;
  /** The connected run, once one exists; no key, so retention keeps the row. */
  @OptionalUuid() runId!: string | null;
  @Text() sessionRef!: string;
  @Clock() firstSeenAt!: Date;
  @Clock() lastSeenAt!: Date;
  /** The issue the run works on, as it was last said: joins usage to it. */
  @OptionalText() issueKey!: string | null;
}
