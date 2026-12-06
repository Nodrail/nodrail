import type { MigrationInterface, QueryRunner } from "typeorm";
import { scrubbedValue, scrubReceiptText } from "../receipt-scrub";

/**
 * Cloud keeps only what a contract shares. Before it did, a declared
 * receipt's value kept with a run (`run_steps.receipt.contract`), its
 * refusal reason, and the receipt events Cloud kept of it held every value,
 * free text included. This takes what isn't shared out of every row the
 * new server didn't write (`receipt-scrub.ts` says exactly what stays);
 * `scripts/scrub-receipt-text.ts` runs the same once more after the
 * cutover, for rows an older server wrote meanwhile. Where an earlier
 * version of this migration ran (never in production), a row with neither
 * its contract revision nor its projection kept its `verdict` and the
 * values that aren't text, and keeps them: no text, and nothing classified.
 *
 * It also indexes finished steps by time, for the step query
 * (GET /runs/steps).
 */
const INDEX = `nodrail."run_steps_by_finish"`;

export class ScrubReceiptText9999997200000 implements MigrationInterface {
  /** What a stored value keeps, for tests: the scrub's own rule. */
  static readonly scrubbed = scrubbedValue;

  // Separate transactions: each batch is short, and the index is built
  // concurrently, which no transaction may hold.
  transaction = false;

  async up(runner: QueryRunner) {
    // Events kept from now on are the new server's, or the script's to
    // scrub with the cutover time: this run never touches them.
    const [{ started }] = (await runner.query(
      "SELECT clock_timestamp() AS started",
    )) as [{ started: Date }];
    const counts = await scrubReceiptText(runner, started);
    console.info(
      `ScrubReceiptText: ${counts.steps} steps and ${counts.events} events scrubbed; ${counts.withoutRevision} of them had no contract revision or projection and kept nothing of their value.`,
    );
    // A concurrent build that failed leaves an invalid index of the name,
    // which IF NOT EXISTS would keep: it goes first.
    const [invalid] = (await runner.query(
      `SELECT 1 FROM pg_index WHERE indexrelid = to_regclass($1)
         AND NOT indisvalid`,
      [INDEX],
    )) as unknown[];
    if (invalid) await runner.query(`DROP INDEX CONCURRENTLY ${INDEX}`);
    await runner.query(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "run_steps_by_finish"
         ON nodrail.run_steps ("workspace_id", "finished_at")`,
    );
  }

  async down(runner: QueryRunner) {
    // Scrubbed text is gone for good; only the index comes out, never
    // waiting long for the table. Taking migrations back may run inside a
    // transaction, so not concurrently, and the wait is set for this
    // statement alone: a failure is never hidden by putting it back.
    const own = !runner.isTransactionActive;
    if (own) await runner.startTransaction();
    try {
      const [{ lock_timeout: was }] = (await runner.query(
        "SHOW lock_timeout",
      )) as [{ lock_timeout: string }];
      await runner.query("SET LOCAL lock_timeout = '3s'");
      await runner.query(`DROP INDEX IF EXISTS ${INDEX}`);
      await runner.query("SELECT set_config('lock_timeout', $1, true)", [was]);
      if (own) await runner.commitTransaction();
    } catch (error) {
      if (own) await runner.rollbackTransaction();
      throw error;
    }
  }
}
