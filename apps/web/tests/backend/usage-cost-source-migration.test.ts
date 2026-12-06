import { createHash, randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { UsageCostSource9999997300000 } from "@/server/db/migrations/9999997300000-UsageCostSource";
import {
  backendTestDatabase,
  revertMigrationsThrough,
  withMigrationScratch,
} from "../support/local-stack";

const key = (text: string) => createHash("sha256").update(text).digest("hex");

test(
  "where a cost came from: rows kept before are reported, Codex's tokens unpriced, without rewriting the table, and it goes down again",
  () =>
    withMigrationScratch(
      `${backendTestDatabase().database}_cost_source`,
      [UsageCostSource9999997300000],
      async ({ owner, seed, ownerUrl }) => {
        const column = async () =>
          (
            await seed.query(
              `SELECT is_nullable, column_default FROM information_schema.columns
               WHERE table_schema = 'nodrail' AND table_name = 'usage_points'
                 AND column_name = 'cost_source'`,
            )
          ).map(
            (row: { is_nullable: string; column_default: string }) =>
              `${row.is_nullable} ${row.column_default}`,
          );
        const check = async () =>
          (await seed.query(
            `SELECT convalidated FROM pg_constraint
             WHERE conname = 'usage_points_cost_source'`,
          )) as { convalidated: boolean }[];
        expect(await column()).toEqual(["NO 'reported'::text"]);
        expect(await check()).toEqual([{ convalidated: true }]);

        revertMigrationsThrough(ownerUrl, "UsageCostSource");
        expect(await column()).toEqual([]);
        expect(await check()).toEqual([]);

        // Kept before: a Claude Code cost, and a Codex response's tokens.
        await seed.query("SET session_replication_role = replica");
        const [workspace, environment] = [randomUUID(), randomUUID()];
        for (const [source, host, type, tokens, cost] of [
          ["claude_code.api_request", "claude-code", null, null, "0.5"],
          ["codex.sse_event", "codex", "input", 100, null],
        ] as const)
          await seed.query(
            `INSERT INTO nodrail.usage_points
               (workspace_id, environment_id, session_ref, host, signal, source,
                token_type, tokens, cost_usd, temporality, window_start,
                window_end, grew_at, point_key)
             VALUES ($1, $2, $3, $4, 'log', $5, $6, $7, $8, 'event',
                     '2026-11-30T10:00:00Z', '2026-11-30T10:00:00Z',
                     '2026-11-30T10:00:00Z', $9)`,
            [
              workspace,
              environment,
              key(source).slice(0, 32),
              host,
              source,
              type,
              tokens,
              cost,
              key(`${source}/point`),
            ],
          );
        await seed.query("SET session_replication_role = origin");
        const file = async () =>
          (
            await seed.query(
              "SELECT relfilenode FROM pg_class WHERE oid = 'nodrail.usage_points'::regclass",
            )
          )[0].relfilenode as number;
        const before = await file();

        await owner.runMigrations();
        // A constant default is a catalog change: no row was rewritten.
        expect(await file()).toBe(before);
        // Codex's requests never had a cost: their tokens are unpriced,
        // marked as kept before estimates, so they hold no budget.
        expect(
          await seed.query(
            "SELECT source, cost_source FROM nodrail.usage_points ORDER BY source",
          ),
        ).toEqual([
          { source: "claude_code.api_request", cost_source: "reported" },
          { source: "codex.sse_event", cost_source: "unpriced_historic" },
        ]);
        // Row security is back as it was.
        expect(
          await seed.query(
            "SELECT 1 FROM pg_policies WHERE policyname = 'cost_source_backfill'",
          ),
        ).toEqual([]);
        // Only a cost can be estimated, and only tokens unpriced.
        await expect(
          seed.query(
            `UPDATE nodrail.usage_points SET cost_source = 'unpriced'
             WHERE cost_usd IS NOT NULL`,
          ),
        ).rejects.toThrow(/usage_points_cost_source/);
        await expect(
          seed.query(
            `UPDATE nodrail.usage_points SET cost_source = 'estimated'
             WHERE cost_usd IS NULL`,
          ),
        ).rejects.toThrow(/usage_points_cost_source/);
        await seed.query(
          `UPDATE nodrail.usage_points SET cost_source = 'estimated'
           WHERE cost_usd IS NOT NULL`,
        );

        revertMigrationsThrough(ownerUrl, "UsageCostSource");
        expect(await column()).toEqual([]);
        expect(
          await seed.query(
            "SELECT count(*)::int AS n FROM nodrail.usage_points",
          ),
        ).toEqual([{ n: 2 }]);
      },
    ),
  120_000,
);

test(
  "where the earlier-numbered UsageCostSource already ran, it runs again cleanly",
  () =>
    withMigrationScratch(
      `${backendTestDatabase().database}_cost_source_again`,
      [UsageCostSource9999997300000],
      async ({ owner, seed, ownerUrl }) => {
        revertMigrationsThrough(ownerUrl, "UsageCostSource");
        const [workspace, environment] = [randomUUID(), randomUUID()];
        await seed.query("SET session_replication_role = replica");
        await seed.query(
          `INSERT INTO nodrail.usage_points
             (workspace_id, environment_id, session_ref, host, signal, source,
              token_type, tokens, cost_usd, temporality, window_start,
              window_end, grew_at, point_key)
           VALUES ($1, $2, $3, 'codex', 'log', 'codex.sse_event', 'input',
                   100, NULL, 'event', '2026-11-30T10:00:00Z',
                   '2026-11-30T10:00:00Z', '2026-11-30T10:00:00Z', $4)`,
          [workspace, environment, key("s").slice(0, 32), key("old/point")],
        );
        // What 9999997000000-UsageCostSource left: its column, its Codex
        // rows unpriced, its check, and its row in the migrations table.
        await seed.query(`
          ALTER TABLE nodrail.usage_points
            ADD COLUMN cost_source text NOT NULL DEFAULT 'reported';
          UPDATE nodrail.usage_points SET cost_source = 'unpriced'
            WHERE source = 'codex.sse_event';
          ALTER TABLE nodrail.usage_points ADD CONSTRAINT usage_points_cost_source
            CHECK ("cost_source" IN ('reported', 'estimated', 'unpriced') AND ("cost_source" <> 'estimated' OR "cost_usd" IS NOT NULL) AND ("cost_source" <> 'unpriced' OR "tokens" IS NOT NULL));
        `);
        await seed.query(
          `INSERT INTO public.nodrail_migrations ("timestamp", name)
           VALUES (9999997000000, 'UsageCostSource9999997000000')`,
        );
        await seed.query("SET session_replication_role = origin");

        await owner.runMigrations();
        expect(
          await seed.query(
            "SELECT cost_source FROM nodrail.usage_points WHERE workspace_id = $1",
            [workspace],
          ),
        ).toEqual([{ cost_source: "unpriced_historic" }]);
        expect(
          await seed.query(
            `SELECT pg_get_constraintdef(oid) LIKE '%unpriced_historic%' AS current,
                    convalidated
             FROM pg_constraint WHERE conname = 'usage_points_cost_source'`,
          ),
        ).toEqual([{ current: true, convalidated: true }]);
      },
    ),
  120_000,
);
