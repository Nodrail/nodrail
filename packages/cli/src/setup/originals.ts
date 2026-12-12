import { z } from "zod";
import { folderHost } from "../project/host.ts";
import { sha256 } from "../project/lockfile.ts";
import { MCP_FILE, SETTINGS_FILE } from "./claude-code.ts";
import { readBytes } from "./steps.ts";

/**
 * The settings files `apply` adds its entries to, as they were before it
 * first did: `destroy` puts those bytes back, formatting and all, while the
 * file is still exactly what `apply` last wrote. One edited since is never
 * written over: only nodrail's entries come out of it. Kept in a folder git
 * ignores, as such a file can hold a secret its owner doesn't commit.
 */
export const ORIGINALS_DIR = ".nodrail/originals";
const RECORD = `${ORIGINALS_DIR}/record.json`;
const IGNORE = `${ORIGINALS_DIR}/.gitignore`;

/** The only files put back this way, whatever the record says. */
export const SHARED_FILES = [SETTINGS_FILE, MCP_FILE] as const;
type Shared = (typeof SHARED_FILES)[number];

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const recordShape = z.strictObject({
  originals: z.literal(1),
  files: z.partialRecord(
    z.enum(SHARED_FILES),
    /** The hash of the file before nodrail, and of what apply last wrote. */
    z.strictObject({ before: hash, wrote: hash }),
  ),
});
type Files = z.infer<typeof recordShape>["files"];

const copyOf = (path: Shared) => `${ORIGINALS_DIR}/${path}`;

/**
 * The record, or none when it isn't there or can't be read: destroy then
 * takes nodrail's entries out, as it does for an edited file.
 */
function readRecord(root: string): Files {
  const bytes = readBytes(root, RECORD);
  if (!Buffer.isBuffer(bytes)) return {};
  try {
    const parsed = recordShape.safeParse(JSON.parse(bytes.toString("utf8")));
    return parsed.success ? parsed.data.files : {};
  } catch {
    return {};
  }
}

type Change = (path: string, bytes: Buffer | null) => void;

/** One of the shared files as apply writes it. */
export type SharedWrite = {
  path: string;
  bytes: Buffer;
  /** Whether what is there now holds entries nodrail set. */
  holdsOurs: boolean;
};

/**
 * Keeps what each shared file held before nodrail's first write to it. A
 * file edited after one is no longer the one kept, so its copy goes.
 */
export function keepOriginals(
  root: string,
  writes: readonly SharedWrite[],
  change: Change,
) {
  const record = readRecord(root);
  const files: Files = { ...record };
  for (const path of SHARED_FILES) {
    const write = writes.find((each) => each.path === path);
    if (!write) continue;
    const now = readBytes(root, path);
    const wrote = sha256(write.bytes);
    const known = record[path];
    delete files[path];
    if (!Buffer.isBuffer(now)) continue;
    if (known?.wrote === sha256(now)) files[path] = { ...known, wrote };
    else if (!write.holdsOurs) {
      files[path] = { before: sha256(now), wrote };
      change(copyOf(path), now);
    }
  }
  if (JSON.stringify(files) === JSON.stringify(record)) return;
  for (const path of SHARED_FILES)
    if (record[path] && !files[path]) drop(root, copyOf(path), change);
  if (Object.keys(files).length === 0) {
    for (const path of [RECORD, IGNORE]) drop(root, path, change);
    return;
  }
  if (readBytes(root, IGNORE) === null) change(IGNORE, Buffer.from("*\n"));
  change(
    RECORD,
    Buffer.from(`${JSON.stringify({ originals: 1, files }, null, 2)}\n`),
  );
}

/**
 * The bytes to put back at a shared file: its own from before nodrail, only
 * while it holds exactly what apply last wrote, its copy is the one
 * recorded, and no link is on the way. Null otherwise.
 */
export function originalOf(root: string, path: Shared): Buffer | null {
  const known = readRecord(root)[path];
  if (!known || folderHost(root).real(path) !== path) return null;
  const now = readBytes(root, path);
  if (!Buffer.isBuffer(now) || sha256(now) !== known.wrote) return null;
  const copy = readBytes(root, copyOf(path));
  return Buffer.isBuffer(copy) && sha256(copy) === known.before ? copy : null;
}

/** Everything kept here, taken out once Claude Code's setup is. */
export function dropOriginals(root: string, change: Change) {
  for (const path of [...SHARED_FILES.map(copyOf), RECORD, IGNORE])
    drop(root, path, change);
}

const drop = (root: string, path: string, change: Change) => {
  if (Buffer.isBuffer(readBytes(root, path))) change(path, null);
};

/** Where what `dropOriginals` removes was, for the folders it empties. */
export const originalFolders = () => [...SHARED_FILES.map(copyOf), RECORD];
