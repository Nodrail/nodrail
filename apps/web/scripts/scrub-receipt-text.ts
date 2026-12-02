// Takes receipt text out of what an older server kept: the deploy runs it
// once after the new server serves every request, for rows written between
// the ScrubReceiptText migration and the cutover (see COMPATIBILITY.md).
// Connects as the migration role, as migrations do; safe to run again.
//
//   MIGRATION_DATABASE_URL=… node --import tsx scripts/scrub-receipt-text.ts
import { DataSource } from "typeorm";
import { scrubReceiptText } from "../src/server/db/receipt-scrub";

async function main() {
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url) throw new Error("Set MIGRATION_DATABASE_URL to the owner's URL");
  const source = new DataSource({ type: "postgres", url });
  await source.initialize();
  const runner = source.createQueryRunner();
  try {
    const counts = await scrubReceiptText(runner);
    console.info(
      `Scrubbed receipt text: ${counts.steps} steps and ${counts.events} events read; ${counts.withoutRevision} without their contract revision kept only their verdict and non-text values.`,
    );
  } finally {
    await runner.release();
    await source.destroy();
  }
}

main().catch((error: unknown) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
