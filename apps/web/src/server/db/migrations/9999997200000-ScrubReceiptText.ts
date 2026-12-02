import type { MigrationInterface, QueryRunner } from "typeorm";
import { scrubbedValue, scrubReceiptText } from "../receipt-scrub";

/**
 * Receipt text is local first. Before it was, a declared receipt's value
 * kept with a run (`run_steps.receipt.contract`), its refusal reason, and
 * the receipt events Cloud kept of it held free text. This takes that text
 * out of every row the new server didn't write (`receipt-scrub.ts` says
 * exactly what stays); `scripts/scrub-receipt-text.ts` runs the same once
 * more after the cutover, for rows an older server wrote meanwhile.
 *
 * It also indexes finished steps by time, for GET /runs/receipts.
 */
const INDEX = `nodrail."run_steps_by_finish"`;

export class ScrubReceiptText9999997200000 implements MigrationInterface {
  /** What a stored value keeps, for tests: the scrub's own rule. */
  static readonly scrubbed = scrubbedValue;

  // Separate transactions: each batch is short, and the index is built
  // concurrently, which no transaction may hold.
  transaction = false;

  async up(runner: QueryRunner) {
    const counts = await scrubReceiptText(runner);
    console.info(
      `ScrubReceiptText: ${counts.steps} steps and ${counts.events} events read; ${counts.withoutRevision} without their contract revision kept only their verdict and non-text values.`,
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
    // Scrubbed text is gone for good; only the index comes out. Taking
    // migrations back may run inside a transaction, so not concurrently,
    // and never waiting long for the table.
    await runner.query(`SET lock_timeout = '3s'`);
    try {
      await runner.query(`DROP INDEX IF EXISTS ${INDEX}`);
    } finally {
      await runner.query(`RESET lock_timeout`);
    }
  }
}
