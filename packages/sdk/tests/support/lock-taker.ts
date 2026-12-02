// One process taking a lock file with withFileLock, for the lock tests: it
// waits until a shared start time, so the takers race, then records when it
// held the lock (start and end, in ms) to the log, one line per holding.
import { appendFileSync } from "node:fs";
import { withFileLock } from "../../src/ledger.ts";

const [lock, log, start, hold] = process.argv.slice(2);
while (Date.now() < Number(start)) {
  // Spin until every taker is ready.
}
withFileLock(lock!, "busy", () => {
  const from = performance.timeOrigin + performance.now();
  const until = Date.now() + Number(hold);
  while (Date.now() < until) {
    // Hold the lock.
  }
  appendFileSync(
    log!,
    `${from} ${performance.timeOrigin + performance.now()}\n`,
  );
});
