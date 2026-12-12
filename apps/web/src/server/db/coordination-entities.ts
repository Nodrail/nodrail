import { Check, Entity, Index, Unique, type Relation } from "typeorm";
import {
  Clock,
  DatabaseClock,
  Fk,
  Id,
  Int,
  OptionalText,
  OptionalTime,
  OptionalUuid,
  Text,
  Time,
  Uuid,
  inWorkspace,
  schema,
  byKeys,
  Keys,
  keysCheck,
} from "./columns";
import { Environment, Installation } from "./entities";

// Coordinating parallel agents: which sessions are active, from the hook's
// heartbeats; which paths each run touched, as digests only; and which
// run holds each path lock. Nothing here is a value: only sha256 digests
// of session ids, run keys and repository-relative paths.

const ref32 = (column: string) => `"${column}" ~ '^[0-9a-f]{32}$'`;

/**
 * One host session, kept alive by the hook's access checks. It counts as
 * active until its lease runs out or SessionEnd ends it.
 */
@Entity({ schema, name: "active_sessions" })
@Unique("active_sessions_once", ["workspaceId", "installationId", "sessionRef"])
@Index(
  "active_sessions_live",
  ["workspaceId", "environmentId", "projectId", "leaseExpiresAt"],
  { where: `"ended_at" IS NULL` },
)
@Index("active_sessions_by_run", ["workspaceId", "runRef"])
@Check("active_sessions_session_ref", ref32("session_ref"))
@Check("active_sessions_run_ref", ref32("run_ref"))
@Check("active_sessions_host", `"host" ~ '^[a-z][a-z0-9-]{0,39}$'`)
@Check(
  "active_sessions_times",
  `"last_seen_at" >= "started_at" AND "lease_expires_at" > "last_seen_at"`,
)
@Check("active_sessions_keys", keysCheck)
@Index("active_sessions_by_keys", byKeys)
export class ActiveSession {
  @Id() id!: string;
  @Uuid() workspaceId!: string;
  @Uuid() environmentId!: string;
  @Uuid() installationId!: string;
  @Uuid() agentId!: string;
  /** The enrolled project of the installation's credential. */
  @OptionalUuid() projectId!: string | null;
  /** The installation's enrollment owner. */
  @OptionalUuid() userId!: string | null;
  /** sha256 of the host's session id, first 32 hex characters. */
  @Text() sessionRef!: string;
  /** sha256 of the run key, first 32 hex characters. */
  @Text() runRef!: string;
  /** The connected run, once one exists; retention keeps the row without it. */
  @OptionalUuid() runId!: string | null;
  @Text() host!: string;
  @Clock() startedAt!: Date;
  /** Any heartbeat. */
  @Clock() lastSeenAt!: Date;
  /** The latest PreToolUse heartbeat: the session's last tool call. */
  @OptionalTime() lastCallAt!: Date | null;
  @Time() leaseExpiresAt!: Date;
  /** SessionEnd, or a lease the sweep saw run out. */
  @OptionalTime() endedAt!: Date | null;
  @OptionalTime() idleFlaggedAt!: Date | null;
  /** Its run's shared keys, as the latest access check said. */
  @Keys() keys!: Record<string, string>;
  @Fk(() => Installation, {
    workspace_id: "workspaceId",
    installation_id: "id",
    agent_id: "agentId",
    environment_id: "environmentId",
  })
  installation!: Relation<Installation>;
}

/**
 * One subagent dispatch a run limit counts (`count: dispatches`): held from
 * its access check until its outcome, its session's turn or end, or its
 * session's lease runs out. Its value only as a digest.
 */
@Entity({ schema, name: "active_dispatches" })
@Unique("active_dispatches_once", [
  "workspaceId",
  "installationId",
  "callKey",
  "limitId",
])
@Index("active_dispatches_by_value", [
  "workspaceId",
  "environmentId",
  "limitId",
  "valueDigest",
  "leaseExpiresAt",
])
@Index("active_dispatches_by_session", [
  "workspaceId",
  "installationId",
  "sessionRef",
])
@Check("active_dispatches_session_ref", ref32("session_ref"))
@Check("active_dispatches_run_ref", ref32("run_ref"))
@Check("active_dispatches_value", `"value_digest" ~ '^[0-9a-f]{64}$'`)
@Check("active_dispatches_limit", `"limit_id" ~ '^[a-z0-9][a-z0-9_-]{0,62}$'`)
@Check("active_dispatches_call", `length("call_key") BETWEEN 1 AND 200`)
@Check("active_dispatches_times", `"lease_expires_at" > "started_at"`)
export class ActiveDispatch {
  @Id() id!: string;
  @Uuid() workspaceId!: string;
  @Uuid() environmentId!: string;
  @Uuid() installationId!: string;
  @Uuid() agentId!: string;
  @OptionalUuid() projectId!: string | null;
  /** The run limit that counts it. */
  @Text() limitId!: string;
  /** sha256 of the value it is counted under. */
  @Text() valueDigest!: string;
  /** The access check's call key, the same at the call's outcome. */
  @Text() callKey!: string;
  @Text() sessionRef!: string;
  @Text() runRef!: string;
  @OptionalUuid() runId!: string | null;
  @Clock() startedAt!: Date;
  @Time() leaseExpiresAt!: Date;
  @Fk(() => Installation, {
    workspace_id: "workspaceId",
    installation_id: "id",
    agent_id: "agentId",
    environment_id: "environmentId",
  })
  installation!: Relation<Installation>;
}

/**
 * One tool call a run limit counts (`count: calls`): held from its access
 * check until its outcome, its agent's turn or session ends, its run is
 * stopped, or its lease runs out, at most a day after it started whoever
 * extends it. The hook matched the call; what it ran is never here, only
 * digests and the limit's id. People don't read the digests.
 */
@Entity({ schema, name: "active_calls" })
@Unique("active_calls_once", [
  "workspaceId",
  "installationId",
  "callDigest",
  "limitId",
])
@Index("active_calls_by_value", [
  "workspaceId",
  "environmentId",
  "limitId",
  "valueDigest",
  "leaseExpiresAt",
])
@Index("active_calls_by_session", [
  "workspaceId",
  "installationId",
  "sessionRef",
])
@Check("active_calls_session_ref", ref32("session_ref"))
@Check("active_calls_run_ref", ref32("run_ref"))
@Check(
  "active_calls_subagent_ref",
  `"subagent_ref" IS NULL OR ${ref32("subagent_ref")}`,
)
@Check(
  "active_calls_digests",
  `"value_digest" ~ '^[0-9a-f]{64}$' AND "call_digest" ~ '^[0-9a-f]{64}$'`,
)
@Check("active_calls_limit", `"limit_id" ~ '^[a-z0-9][a-z0-9_-]{0,62}$'`)
@Check(
  "active_calls_times",
  `"lease_expires_at" > "started_at" AND "lease_expires_at" <= "started_at" + interval '24 hours'`,
)
export class ActiveCall {
  @Id() id!: string;
  @Uuid() workspaceId!: string;
  @Uuid() environmentId!: string;
  @Uuid() installationId!: string;
  @Uuid() agentId!: string;
  @OptionalUuid() projectId!: string | null;
  /** The run limit that counts it. */
  @Text() limitId!: string;
  /** sha256 of the value it is counted under, salted by workspace. */
  @Text() valueDigest!: string;
  /**
   * sha256 of the host, its session and its id for the call, the same at
   * its outcome: a host's id for a call is only its own within a session.
   */
  @Text() callDigest!: string;
  @Text() sessionRef!: string;
  /** The subagent that made it, hashed; null for the main agent, whose turn end gives back only its own. */
  @OptionalText() subagentRef!: string | null;
  @Text() runRef!: string;
  @OptionalUuid() runId!: string | null;
  @DatabaseClock() startedAt!: Date;
  @Time() leaseExpiresAt!: Date;
  @Fk(() => Installation, {
    workspace_id: "workspaceId",
    installation_id: "id",
    agent_id: "agentId",
    environment_id: "environmentId",
  })
  installation!: Relation<Installation>;
}

/** The repository paths a run changed, by digest, and how often. */
@Entity({ schema, name: "run_touches" })
@Unique("run_touches_once", [
  "workspaceId",
  "environmentId",
  "runRef",
  "pathDigest",
])
@Index("run_touches_by_path", [
  "workspaceId",
  "environmentId",
  "projectId",
  "pathDigest",
])
@Check("run_touches_run_ref", ref32("run_ref"))
@Check("run_touches_path_digest", `"path_digest" ~ '^[0-9a-f]{64}$'`)
@Check("run_touches_count", `"touches" >= 1 AND "last_at" >= "first_at"`)
@Check(
  "run_touches_repository",
  `"repository" IS NULL OR "repository" ~ '^[0-9a-f]{64}$'`,
)
export class RunTouch {
  @Id() id!: string;
  @Uuid() workspaceId!: string;
  @Uuid() environmentId!: string;
  @OptionalUuid() projectId!: string | null;
  @Text() runRef!: string;
  @OptionalUuid() runId!: string | null;
  /** sha256 of the repository-relative POSIX path, 64 hex characters. */
  @Text() pathDigest!: string;
  /**
   * sha256 of the repository's identity (its origin's host/owner/name, or
   * its git folder when it has no remote): paths only overlap within one.
   * Null only for touches recorded before it was kept.
   */
  @OptionalText() repository!: string | null;
  @Clock() firstAt!: Date;
  @Clock() lastAt!: Date;
  @Int({ default: 1 }) touches!: number;
  @Fk(() => Environment, inWorkspace("environment_id"))
  environment!: Relation<Environment>;
}

/**
 * Who holds an `exclusive_paths` lock in a project (or a repository).
 * A lock whose time is up is free, and the next run takes it over.
 */
@Entity({ schema, name: "path_locks" })
@Unique("path_locks_once", [
  "workspaceId",
  "environmentId",
  "scopeKey",
  "lockKey",
])
@Check(
  "path_locks_scope",
  `"scope_key" = 'environment' OR "scope_key" ~ '^repo:[0-9a-f]{64}$' OR "scope_key" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`,
)
@Check("path_locks_lock_key", `"lock_key" ~ '^[a-z0-9][a-z0-9_-]{0,62}$'`)
@Check("path_locks_run_ref", ref32("run_ref"))
@Check("path_locks_session_ref", ref32("session_ref"))
@Check("path_locks_times", `"expires_at" > "acquired_at"`)
export class PathLock {
  @Id() id!: string;
  @Uuid() workspaceId!: string;
  @Uuid() environmentId!: string;
  /**
   * The enrolled project's id; else `repo:<sha256>`, the repository's
   * digest, for an installation enrolled for the whole environment, so a
   * lock in one repository never holds another's paths. (`environment` was
   * the scope before repositories were told apart.)
   */
  @Text() scopeKey!: string;
  /** The path lock's id in the policy. */
  @Text() lockKey!: string;
  @Text() runRef!: string;
  @OptionalUuid() runId!: string | null;
  @Text() sessionRef!: string;
  @Clock() acquiredAt!: Date;
  @Time() expiresAt!: Date;
  @Fk(() => Environment, inWorkspace("environment_id"))
  environment!: Relation<Environment>;
}
