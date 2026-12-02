// Takes receipt text out of what an older server kept until the new one
// took over: the deploy runs it once, off-peak, after the cutover, with
// the cutover time (see COMPATIBILITY.md). Events kept from that time on
// are the new server's and are never touched; running it again with the
// same time changes nothing. Connects as the migration role.
//
//   MIGRATION_DATABASE_URL=… node --import tsx scripts/scrub-receipt-text.ts \
//     --before 2026-12-02T10:00:00Z
import { DataSource } from "typeorm";
import { cutoverOf, scrubReceiptText } from "../src/server/db/receipt-scrub";

async function main() {
  const before = cutoverOf(process.argv.slice(2));
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url) throw new Error("Set MIGRATION_DATABASE_URL to the owner's URL");
  const source = new DataSource({ type: "postgres", url });
  await source.initialize();
  const runner = source.createQueryRunner();
  try {
    const counts = await scrubReceiptText(runner, before);
    console.info(
      `Scrubbed receipt text: ${counts.steps} steps and ${counts.events} events changed; ${counts.withoutRevision} of them had no contract revision or projection and kept only their verdict and non-text values.`,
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
