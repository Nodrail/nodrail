// Replacing a file that other hooks read at the same time.
import { renameSync } from "node:fs";

/** On Windows, what a step on a path another process has open fails with. */
export const openElsewhere = (error: unknown, platform = process.platform) =>
  platform === "win32" &&
  ["EPERM", "EACCES", "EBUSY"].includes(
    (error as NodeJS.ErrnoException).code ?? "",
  );

/**
 * Runs `step`, which replaces or removes a file whole. On Windows that fails
 * while another hook has the file open to read it, for a moment: it is tried
 * again then, 40 times at most, and the last failure is thrown. `step` checks
 * first whatever must still hold, such as its lock, as time passes between.
 */
export function retryWhileOpen(step: () => void) {
  for (let left = 40; ; left -= 1) {
    try {
      return step();
    } catch (error) {
      if (left <= 1 || !openElsewhere(error)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
}

/** Moves `temporary` over `file`, so a reader never sees half of it. */
export const replaceFile = (temporary: string, file: string) =>
  retryWhileOpen(() => renameSync(temporary, file));
