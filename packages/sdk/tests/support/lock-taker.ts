// One process taking a lock with withProcessLock, for the lock tests: it
// waits until a shared start time, so the takers race, then records when it
// held the lock (start and end, in ms) to the log, one line per holding.
import { appendFileSync } from "node:fs";
import { withProcessLock } from "../../src/local-lock.ts";

const [lock, log, start, hold] = process.argv.slice(2);
while (Date.now() < Number(start)) {
  // Spin until every taker is ready.
}
withProcessLock(
  lock!,
  () => {
    const from = performance.timeOrigin + performance.now();
    const until = Date.now() + Number(hold);
    while (Date.now() < until) {
      // Hold the lock.
    }
    appendFileSync(
      log!,
      `${from} ${performance.timeOrigin + performance.now()}\n`,
    );
  },
  undefined,
  { wait: 10_000, busy: "busy" },
);
