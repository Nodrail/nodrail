// One process taking a lock with withProcessLock, for the lock tests: it
// waits until a shared start time, so the takers race, then records when it
// held the lock (start and end) to the log, one line per holding.
//
// The times come from process.hrtime: the machine's monotonic clock
// (CLOCK_MONOTONIC, mach time, QueryPerformanceCounter), one clock that
// every process reads alike. performance.timeOrigin + performance.now() is
// not: each process fixes its own origin from the wall clock when it starts,
// a fraction of a millisecond apart, so a holding that started after the
// last one ended could read as starting before it.
import { appendFileSync } from "node:fs";
import { withProcessLock } from "../../src/local-lock.ts";

const [lock, log, start, hold] = process.argv.slice(2);
while (Date.now() < Number(start)) {
  // Spin until every taker is ready.
}
withProcessLock(
  lock!,
  () => {
    const from = process.hrtime.bigint();
    const until = Date.now() + Number(hold);
    while (Date.now() < until) {
      // Hold the lock.
    }
    appendFileSync(log!, `${from} ${process.hrtime.bigint()}\n`);
  },
  undefined,
  { wait: 10_000, busy: "busy" },
);
