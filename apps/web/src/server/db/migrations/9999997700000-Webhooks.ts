import type { MigrationInterface, QueryRunner } from "typeorm";

const outbox = "nodrail.notification_outbox";
const endpoints = "nodrail.webhook_endpoints";

const kinds = (list: string[]) =>
  `CHECK ("kind" IN (${list.map((kind) => `'${kind}'`).join(", ")}))`;
const emailKinds = ["integration_stale", "usage_alert"];
const eventKinds = [
  "job.attempt.finished",
  "gate.held",
  "budget.reached",
  "run.stopped",
  "webhook.test",
];
const emailOnly = `CHECK ("channel" = 'email')`;
const channels = `CHECK (("channel" = 'email' AND "recipient_user_id" IS NOT NULL AND "recipient_email" IS NOT NULL AND "endpoint_id" IS NULL) OR ("channel" = 'webhook' AND "endpoint_id" IS NOT NULL AND "recipient_user_id" IS NULL AND "recipient_email" IS NULL))`;

/**
 * Signed webhooks (J4): events out through `notification_outbox`.
 *
 * - `webhook_endpoints`: what an admin configured, by the name a
 *   notification's `to.webhook` gives. The signing secret is kept sealed
 *   (AES-256-GCM under the deployment's WEBHOOK_SECRETS_KEY) and only the
 *   delivery role reads it: the app writes it once and clears it on delete,
 *   people's reads see its last four characters. A deleted endpoint stays,
 *   without its secret, so the deliveries that name it still do.
 * - `intended_revisions.notifications`: a published revision's webhook
 *   notifications as declared; the server compiles them again before it
 *   sends anything.
 * - `notification_outbox`: a row is an email to a member or a webhook
 *   delivery to an endpoint, never both; its kind is the event's type. People
 *   who may read the workspace see webhook rows' delivery state, never their
 *   payload or an email's recipient.
 *
 * A new table, a column with a constant default and nullable columns:
 * nothing is backfilled and every existing row is an email, as the new
 * check says. Going down drops what webhooks queued with the table and
 * puts the email-only checks back.
 */
export class Webhooks9999997700000 implements MigrationInterface {
  async up(queryRunner: QueryRunner) {
    const run = (sql: string) => queryRunner.query(sql);
    await run("SET LOCAL lock_timeout = '5s'");
    await run(
      `CREATE TABLE "nodrail"."webhook_endpoints" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "workspace_id" uuid NOT NULL, "name" text NOT NULL, "url" text NOT NULL, "secret_sealed" text, "secret_hint" text NOT NULL, "created_by" uuid NOT NULL, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(), "deleted_at" TIMESTAMP WITH TIME ZONE, CONSTRAINT "UQ_e646a090bbd327a64a3099c960d" UNIQUE ("workspace_id", "id"), CONSTRAINT "webhook_endpoints_hint" CHECK ("secret_hint" ~ '^[A-Za-z0-9_-]{4}$'), CONSTRAINT "webhook_endpoints_secret" CHECK (("deleted_at" IS NULL) = ("secret_sealed" IS NOT NULL) AND ("secret_sealed" IS NULL OR "secret_sealed" ~ '^v2:[0-9a-f]{8}:[A-Za-z0-9_-]+$')), CONSTRAINT "webhook_endpoints_url" CHECK (length("url") BETWEEN 8 AND 2000 AND "url" ~ '^https?://'), CONSTRAINT "webhook_endpoints_name" CHECK ("name" ~ '^[a-z][a-z0-9-]{0,62}$'), CONSTRAINT "PK_054c4cfb95223732f5939d2d546" PRIMARY KEY ("id"))`,
    );
    await run(
      `CREATE UNIQUE INDEX "webhook_endpoints_active_name" ON "nodrail"."webhook_endpoints"  ("workspace_id", "name") WHERE "deleted_at" IS NULL`,
    );
    await run(
      `ALTER TABLE "nodrail"."webhook_endpoints" ADD CONSTRAINT "FK_a37f51d7045b4f19721c6813c63" FOREIGN KEY ("workspace_id") REFERENCES "nodrail"."workspaces"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await run(
      `ALTER TABLE "nodrail"."intended_revisions" ADD "notifications" jsonb NOT NULL DEFAULT '[]'`,
    );
    await run(
      `ALTER TABLE "nodrail"."intended_revisions" ADD CONSTRAINT "intended_revisions_notifications" CHECK (jsonb_typeof("notifications") = 'array' AND length("notifications"::text) <= 65536)`,
    );

    await run(`ALTER TABLE ${outbox} ADD "endpoint_id" uuid`);
    await run(
      `ALTER TABLE ${outbox} ALTER COLUMN "recipient_user_id" DROP NOT NULL`,
    );
    await run(
      `ALTER TABLE ${outbox} ALTER COLUMN "recipient_email" DROP NOT NULL`,
    );
    await run(
      `ALTER TABLE ${outbox} ADD CONSTRAINT "FK_2b7340c19db804993ca56c3efd3" FOREIGN KEY ("endpoint_id", "workspace_id") REFERENCES "nodrail"."webhook_endpoints"("id","workspace_id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await run(
      `CREATE INDEX "notification_outbox_by_endpoint" ON ${outbox}  ("workspace_id", "endpoint_id", "created_at") `,
    );
    await run(`ALTER TABLE ${outbox} DROP CONSTRAINT "notification_channel"`);
    await run(
      `ALTER TABLE ${outbox} ADD CONSTRAINT "notification_channel" ${channels}`,
    );
    await run(`ALTER TABLE ${outbox} DROP CONSTRAINT "notification_kind"`);
    await run(
      `ALTER TABLE ${outbox} ADD CONSTRAINT "notification_kind" ${kinds([...emailKinds, ...eventKinds])}`,
    );

    await run(`ALTER TABLE ${endpoints} ENABLE ROW LEVEL SECURITY`);
    await run(`ALTER TABLE ${endpoints} FORCE ROW LEVEL SECURITY`);
    await run(`CREATE POLICY tenant ON ${endpoints}
      USING (workspace_id = nodrail.current_workspace_id())
      WITH CHECK (workspace_id = nodrail.current_workspace_id())`);
    // Delivery crosses workspaces, as it does for the outbox.
    await run(`CREATE POLICY notifier_delivery ON ${endpoints}
      FOR SELECT TO nodrail_notifier USING (true)`);
    const visible =
      "id, workspace_id, name, url, secret_hint, created_by, created_at, deleted_at";
    await run(
      `GRANT SELECT (${visible}), INSERT ON ${endpoints} TO nodrail_app`,
    );
    await run(
      `GRANT UPDATE (deleted_at, secret_sealed) ON ${endpoints} TO nodrail_app`,
    );
    await run(
      `GRANT SELECT (${visible}) ON ${endpoints} TO nodrail_member_read`,
    );
    await run(
      `GRANT SELECT (id, workspace_id, url, secret_sealed, deleted_at) ON ${endpoints} TO nodrail_notifier`,
    );

    // People read a webhook's deliveries; never an email row or a payload.
    await run(`CREATE POLICY member_webhooks ON ${outbox} AS RESTRICTIVE
      FOR SELECT TO nodrail_member_read USING (channel = 'webhook')`);
    await run(
      `GRANT SELECT (id, workspace_id, kind, channel, endpoint_id, state, attempts, available_at, delivered_at, last_error, created_at) ON ${outbox} TO nodrail_member_read`,
    );
  }

  async down(queryRunner: QueryRunner) {
    const run = (sql: string) => queryRunner.query(sql);
    await run("SET LOCAL lock_timeout = '5s'");
    await run(`DROP POLICY member_webhooks ON ${outbox}`);
    await run(`REVOKE SELECT ON ${outbox} FROM nodrail_member_read`);
    await run(`DELETE FROM ${outbox} WHERE "channel" = 'webhook'`);
    await run(`ALTER TABLE ${outbox} DROP CONSTRAINT "notification_kind"`);
    await run(
      `ALTER TABLE ${outbox} ADD CONSTRAINT "notification_kind" ${kinds(emailKinds)}`,
    );
    await run(`ALTER TABLE ${outbox} DROP CONSTRAINT "notification_channel"`);
    await run(
      `ALTER TABLE ${outbox} ADD CONSTRAINT "notification_channel" ${emailOnly}`,
    );
    await run(`DROP INDEX "nodrail"."notification_outbox_by_endpoint"`);
    await run(
      `ALTER TABLE ${outbox} DROP CONSTRAINT "FK_2b7340c19db804993ca56c3efd3"`,
    );
    await run(
      `ALTER TABLE ${outbox} ALTER COLUMN "recipient_email" SET NOT NULL`,
    );
    await run(
      `ALTER TABLE ${outbox} ALTER COLUMN "recipient_user_id" SET NOT NULL`,
    );
    await run(`ALTER TABLE ${outbox} DROP COLUMN "endpoint_id"`);
    await run(
      `ALTER TABLE "nodrail"."intended_revisions" DROP CONSTRAINT "intended_revisions_notifications"`,
    );
    await run(
      `ALTER TABLE "nodrail"."intended_revisions" DROP COLUMN "notifications"`,
    );
    // Its policies, grants, index and keys go with the table.
    await run(`DROP TABLE ${endpoints}`);
  }
}
