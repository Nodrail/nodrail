import { Check, Entity, Index, type Relation } from "typeorm";
import {
  Clock,
  Fk,
  Id,
  OptionalText,
  OptionalTime,
  Text,
  Uuid,
  schema,
} from "./columns";
import { Workspace } from "./entities";

/**
 * The Ed25519 key a workspace's "neither stopped nor paused" answers are
 * signed with. The public half is what a project pins; the private half is
 * kept sealed (`v<n>:<key id>:<iv|tag|ciphertext>`, as a webhook's secret
 * is), read only by the application role, which signs, and cleared when the
 * key is retired.
 *
 * A key is pending until it is activated, and one at most of each is there:
 * the pending key's public half is published, so projects pin it beside the
 * one that signs, and then, in one transaction, the old key is retired and
 * the pending one activated. Two never sign at once.
 */
@Entity({ schema, name: "workspace_signing_keys" })
@Index("workspace_signing_keys_signing", ["workspaceId"], {
  unique: true,
  where: `"activated_at" IS NOT NULL AND "retired_at" IS NULL`,
})
@Index("workspace_signing_keys_pending", ["workspaceId"], {
  unique: true,
  where: `"activated_at" IS NULL AND "retired_at" IS NULL`,
})
@Check("workspace_signing_keys_public", `"public_key" ~ '^[A-Za-z0-9_-]{43}$'`)
@Check(
  "workspace_signing_keys_secret",
  `("retired_at" IS NULL) = ("secret_sealed" IS NOT NULL) AND ("secret_sealed" IS NULL OR (length("secret_sealed") <= 1000 AND "secret_sealed" ~ '^v[0-9]+:[0-9a-f]{8}:[A-Za-z0-9_-]+$'))`,
)
export class WorkspaceSigningKey {
  @Id() id!: string;
  @Uuid() workspaceId!: string;
  /** The raw 32-byte public key, base64url. */
  @Text() publicKey!: string;
  /** The sealed private key; null once retired. */
  @OptionalText() secretSealed!: string | null;
  @Clock() createdAt!: Date;
  /** When it began to sign; null while it is pending. */
  @OptionalTime() activatedAt!: Date | null;
  /** When it stopped, or a pending key was given up. */
  @OptionalTime() retiredAt!: Date | null;
  @Fk(() => Workspace, { workspace_id: "id" })
  workspace!: Relation<Workspace>;
}
