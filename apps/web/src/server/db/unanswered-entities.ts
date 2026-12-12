import { Check, Column, Entity, Index, Unique, type Relation } from "typeorm";
import {
  DatabaseClock,
  Fk,
  Id,
  OptionalUuid,
  Text,
  Time,
  Uuid,
  schema,
} from "./columns";
import { Installation } from "./entities";

/**
 * A call that went ahead while this server couldn't answer, past entries
 * marked `unreachable: allow`, as the installation's hook told it once it
 * could. The machine's own claim and a record only: nothing that decides,
 * counts or authorizes reads it. It names the tool, the operation and the
 * entries' ids, never a command or an argument. Both names are a rule's
 * (`ruleKey` in @nodrail/sdk tags any other), which keeps a line of shell
 * out; that a single word is a name, only the hook that sends it can say.
 */
@Entity({ schema, name: "unanswered_calls" })
@Unique("unanswered_calls_once", [
  "workspaceId",
  "installationId",
  "eventDigest",
])
@Index("unanswered_calls_by_run", ["workspaceId", "environmentId", "runRef"])
@Index("unanswered_calls_by_receipt", ["receivedAt"])
@Check(
  "unanswered_calls_refs",
  `"run_ref" ~ '^[0-9a-f]{32}$' AND "event_digest" ~ '^[0-9a-f]{64}$'`,
)
@Check(
  "unanswered_calls_call",
  `"tool" ~ '^[a-z0-9_-]{1,64}$' AND "operation" ~ '^[a-z0-9_.-]{1,128}$'`,
)
@Check(
  "unanswered_calls_entries",
  `jsonb_typeof("entries") = 'array' AND jsonb_array_length("entries") <= 200 AND NOT jsonb_path_exists("entries", 'strict $[*] ? (@.type() != "string" || !(@ like_regex "^[a-z0-9][a-z0-9_.-]{0,127}$"))')`,
)
export class UnansweredCall {
  @Id() id!: string;
  @Uuid() workspaceId!: string;
  @Uuid() environmentId!: string;
  @Uuid() installationId!: string;
  @Uuid() agentId!: string;
  /** The enrolled project of the installation's credential. */
  @OptionalUuid() projectId!: string | null;
  /** sha256 of the run key, first 32 hex characters. */
  @Text() runRef!: string;
  /** The connected run, once one exists; the row outlives it. */
  @OptionalUuid() runId!: string | null;
  /** sha256 of the ledger's record, so one sent twice is kept once. */
  @Text() eventDigest!: string;
  @Text() tool!: string;
  @Text() operation!: string;
  /** The ids of the entries it went past; none when only a stop went unconfirmed. */
  @Column({ type: "jsonb", default: () => "'[]'" }) entries!: string[];
  /** When it happened, by the machine's clock. */
  @Time() occurredAt!: Date;
  @DatabaseClock() receivedAt!: Date;
  @Fk(() => Installation, {
    workspace_id: "workspaceId",
    installation_id: "id",
    agent_id: "agentId",
    environment_id: "environmentId",
  })
  installation!: Relation<Installation>;
}
