import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** What a reporting queue holds on disk, in order: its spool and batches. */
export const queued = (folder: string) =>
  readdirSync(folder)
    .filter((name) => name === "spool.jsonl" || name.startsWith("batch-"))
    .flatMap((name) =>
      readFileSync(join(folder, name), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    );
