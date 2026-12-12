// Reads a small file whose place something else could hold.
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

/**
 * The text of a regular file of at most `max` bytes; null for anything else
 * or anything larger. A pipe or a device is neither waited on nor read. It
 * is measured and read through one handle, whatever replaces the file
 * meanwhile. Throws when it can't be opened.
 */
export function readSmall(file: string, max: number): string | null {
  // O_NONBLOCK: opening a pipe doesn't wait for a writer. Windows has none.
  const handle = openSync(
    file,
    constants.O_RDONLY | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const state = fstatSync(handle);
    if (!state.isFile() || state.size > max) return null;
    // One byte more than it said it holds: filled, it grew meanwhile.
    const bytes = Buffer.alloc(state.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = readSync(handle, bytes, length, bytes.length - length, null);
      if (!read) break;
      length += read;
    }
    return length > state.size ? null : bytes.toString("utf8", 0, length);
  } finally {
    closeSync(handle);
  }
}
