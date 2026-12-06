// Where the check runner's copies live, and how their files are written:
// the person's checks folder (~/.nodrail/checks: outside every work tree,
// guarded like the ledger, with nothing above it a resolver would find),
// swept of copies a stopped server left, and blobs streamed from git's
// object store with no filter applied.
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import nodePath from "node:path";
import { checksDirectory } from "@nodrail/sdk/ledger";
import { gitEnvironment, hardenedArgs } from "@nodrail/sdk/revision";

/** What a tool climbing out of a copy would take as the project's. */
const FOUND_BY_CLIMBING = ["node_modules", "package.json", ".git"];

/**
 * The person's checks folder: theirs alone, not a link, and with no folder
 * above it holding node_modules, package.json or .git.
 */
export function checksRoot() {
  const base = checksDirectory();
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const stat = lstatSync(base);
  const shared =
    process.platform !== "win32" &&
    (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0);
  if (!stat.isDirectory() || shared)
    throw new Error(
      `${base} isn't a folder only this user can write; remove it and try again`,
    );
  const real = realpathSync(base);
  for (
    let above = nodePath.dirname(real);
    ;
    above = nodePath.dirname(above)
  ) {
    const found = FOUND_BY_CLIMBING.find((name) =>
      existsSync(nodePath.join(above, name)),
    );
    if (found)
      throw new Error(
        `checks run in copies under ${real}, but ${nodePath.join(above, found)} is above it, where a check's tools would find it by climbing out of the copy; move it away and restart`,
      );
    if (nodePath.dirname(above) === above) break;
  }
  return real;
}

/** Removes a folder, retrying while Windows holds a file open; never throws. */
export function removeQuietly(folder: string) {
  try {
    rmSync(folder, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
  } catch {
    // Left for the next start's sweep.
  }
}

/** When a process started, as `ps` tells it (POSIX), or null when it can't. */
function startOf(pid: number): string | null {
  if (process.platform === "win32") return null;
  const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", LC_ALL: "C" },
    timeout: 2000,
  });
  return result.status === 0 ? result.stdout.trim() || null : null;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

let ownStart: string | null | undefined;

/**
 * What a copy's marker records: the server that made it, and the process
 * group of the check running in it, each with its start time, so a later
 * sweep never mistakes a reused id for them.
 */
type Marker = {
  pid: number;
  started: string | null;
  group?: { pid: number; started: string | null };
};

const MARKER = "marker.json";

/** A new copy folder of this server's, with its marker. */
export function newCopyFolder() {
  const folder = mkdtempSync(nodePath.join(checksRoot(), `${process.pid}-`));
  ownStart ??= startOf(process.pid);
  const marker: Marker = { pid: process.pid, started: ownStart };
  writeFileSync(nodePath.join(folder, MARKER), JSON.stringify(marker));
  return {
    folder,
    /** Records the process group a check's process leads, while it runs. */
    group: (pid: number) => {
      const group = { pid, started: startOf(pid) };
      writeFileSync(
        nodePath.join(folder, MARKER),
        JSON.stringify({ ...marker, group }),
      );
    },
  };
}

function readMarker(folder: string): Marker | null {
  try {
    const marker = JSON.parse(
      readFileSync(nodePath.join(folder, MARKER), "utf8"),
    ) as Marker;
    return Number.isSafeInteger(marker.pid) ? marker : null;
  } catch {
    return null;
  }
}

/** Whether the process that wrote `pid` and `started` still runs. */
const stillRuns = (pid: number, started: string | null | undefined) =>
  alive(pid) && (!started || startOf(pid) === started);

/**
 * Kills what is left of a stopped check's process group (POSIX): only
 * while the group exists and its leader is gone or the same process. A
 * group id isn't reused while any process is in the group, so a live
 * group with a dead leader is still the check's.
 */
function killLeftGroup(group: Marker["group"]) {
  if (!group || process.platform === "win32") return;
  if (!Number.isSafeInteger(group.pid) || group.pid <= 1) return;
  try {
    process.kill(-group.pid, 0);
  } catch {
    return;
  }
  if (alive(group.pid) && startOf(group.pid) !== group.started) return;
  try {
    process.kill(-group.pid, "SIGKILL");
  } catch {
    // Gone meanwhile.
  }
}

/**
 * Removes the copies of check servers that are no longer running, killing
 * a check's process group one of them left behind.
 */
export function sweepCopies() {
  let base: string;
  try {
    base = checksRoot();
  } catch {
    return;
  }
  for (const name of readdirSync(base)) {
    const pid = Number(/^(\d+)-/.exec(name)?.[1]);
    if (!pid || pid === process.pid) continue;
    const folder = nodePath.join(base, name);
    const marker = readMarker(folder);
    if (stillRuns(pid, marker?.pid === pid ? marker.started : null)) continue;
    killLeftGroup(marker?.group);
    removeQuietly(folder);
  }
}

/** Writes each blob to its path, streamed from one `git cat-file --batch`. */
export function writeBlobs(
  root: string,
  filters: string[],
  blobs: { oid: string; to: string }[],
  deadline: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!blobs.length) return resolve();
    const child = spawn(
      "git",
      [...hardenedArgs(filters), "cat-file", "--batch"],
      {
        cwd: root,
        env: gitEnvironment(),
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      },
    );
    const timer = setTimeout(
      () => child.kill("SIGKILL"),
      Math.max(0, deadline - Date.now()),
    );
    let pending = Buffer.alloc(0);
    let index = 0;
    let failed: Error | null = null;
    child.stdout.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        const newline = pending.indexOf(0x0a);
        if (newline < 0) return;
        const [oid, type, size] = pending
          .subarray(0, newline)
          .toString("utf8")
          .split(" ");
        const blob = blobs[index];
        if (!blob || oid !== blob.oid || type !== "blob") {
          failed ??= new Error("git cat-file answered out of order");
          child.kill("SIGKILL");
          return;
        }
        const length = Number(size);
        if (pending.length < newline + 1 + length + 1) return;
        mkdirSync(nodePath.dirname(blob.to), { recursive: true });
        writeFileSync(
          blob.to,
          pending.subarray(newline + 1, newline + 1 + length),
          { flag: "wx" },
        );
        pending = pending.subarray(newline + 1 + length + 1);
        index += 1;
      }
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(blobs.map((blob) => `${blob.oid}\n`).join(""));
    child.once("error", reject);
    child.once("close", (code) => {
      clearTimeout(timer);
      if (failed) reject(failed);
      else if (code !== 0 || index !== blobs.length)
        reject(new Error("git cat-file failed or ran out of time"));
      else resolve();
    });
  });
}
