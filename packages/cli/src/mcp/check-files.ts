// Where the check runner's copies live, and how their files are written:
// the user's checks folder (outside every work tree, guarded like the
// ledger), swept of copies a stopped server left, and blobs streamed from
// git's object store with no filter applied.
import { spawn } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import nodePath from "node:path";
import { checksDirectory } from "@nodrail/sdk/ledger";
import { gitEnvironment, hardenedArgs } from "@nodrail/sdk/revision";

/** The user's checks folder: theirs alone, and not a link. */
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
  return realpathSync(base);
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

/** Removes the copies of check servers that are no longer running. */
export function sweepCopies() {
  let base: string;
  try {
    base = checksRoot();
  } catch {
    return;
  }
  for (const name of readdirSync(base)) {
    const pid = Number(/^(\d+)-/.exec(name)?.[1]);
    if (!pid) continue;
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH")
        removeQuietly(nodePath.join(base, name));
    }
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
