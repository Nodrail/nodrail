// A file written whole (temporary file, then rename), so a reader never
// sees half of it.
import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";

/** Writes `text` to `file`; `before` runs last, and stops it by throwing. */
export function writeWhole(file: string, text: string, before?: () => void) {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, text, { flag: "wx", mode: 0o600 });
    before?.();
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}
