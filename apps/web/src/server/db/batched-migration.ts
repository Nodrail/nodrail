import type { QueryRunner } from "typeorm";

/**
 * What a migration that backfills a column uses, so a large table is never
 * locked for long: short transactions, batches by id, and NOT NULL added
 * through a check validated on its own. For migrations with
 * `transaction = false`.
 */

/** One transaction that waits at most 3 s for a lock, or fails and rolls back. */
export async function briefly<T>(
  runner: QueryRunner,
  work: () => Promise<T>,
): Promise<T> {
  await runner.startTransaction();
  let committed = false;
  try {
    await runner.query("SET LOCAL lock_timeout = '3s'");
    const result = await work();
    await runner.commitTransaction();
    committed = true;
    return result;
  } finally {
    if (!committed) await runner.rollbackTransaction();
  }
}

/**
 * Sets `assignment` (on alias `t`) for the rows `pending` selects, a
 * thousand at a time in id order, each batch in a transaction of its own.
 */
export async function fillInBatches(
  runner: QueryRunner,
  table: string,
  assignment: string,
  pending: string,
) {
  /** The batch after `from`, filled; its last id, or null when none was left. */
  const batch = (from: string | null) =>
    briefly(runner, async (): Promise<string | null> => {
      const [rows] = (await runner.query(
        `UPDATE ${table} t SET ${assignment}
         WHERE t.id IN (SELECT id FROM ${table}
                        WHERE ${pending} AND ($1::uuid IS NULL OR id > $1)
                        ORDER BY id LIMIT 1000)
         RETURNING t.id`,
        [from],
      )) as [{ id: string }[], number];
      return (
        rows
          .map((row) => row.id)
          .sort()
          .at(-1) ?? null
      );
    });
  for (let after = await batch(null); after !== null;)
    after = await batch(after);
}

/** A filled column made NOT NULL, the scan done under a weak lock. */
export async function requireFilled(
  runner: QueryRunner,
  table: string,
  column: string,
) {
  const check = `${column}_filled`;
  await briefly(runner, () =>
    runner.query(
      `ALTER TABLE ${table} ADD CONSTRAINT ${check} CHECK (${column} IS NOT NULL) NOT VALID`,
    ),
  );
  await briefly(runner, () =>
    runner.query(`ALTER TABLE ${table} VALIDATE CONSTRAINT ${check}`),
  );
  await briefly(runner, () =>
    runner.query(
      `ALTER TABLE ${table} ALTER COLUMN ${column} SET NOT NULL;
       ALTER TABLE ${table} DROP CONSTRAINT ${check}`,
    ),
  );
}
