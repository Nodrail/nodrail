// A stand-in for Git LFS on PATH, for tests: `git-lfs clean` stores text
// upper-cased, `smudge` checks it out lower-cased, and `filter-process`
// speaks git's long-running filter protocol doing the same. With the
// config `git lfs install` writes, a repository then behaves as one with
// Git LFS: what is stored differs from what is checked out. POSIX only.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The global git config `git lfs install` writes. */
export const GIT_LFS_CONFIG = `[filter "lfs"]
\tclean = git-lfs clean -- %f
\tsmudge = git-lfs smudge -- %f
\tprocess = git-lfs filter-process
\trequired = true
`;

const PROGRAM = String.raw`
const [mode] = process.argv.slice(2);
const convert = (command, text) =>
  command === "clean" ? text.toUpperCase() : text.toLowerCase();
if (mode !== "filter-process") {
  const chunks = [];
  process.stdin.on("data", (c) => chunks.push(c));
  process.stdin.on("end", () =>
    process.stdout.write(convert(mode, Buffer.concat(chunks).toString())),
  );
} else {
  let pending = Buffer.alloc(0);
  const packets = [];
  const line = (text) => {
    const body = Buffer.from(text);
    return Buffer.concat([
      Buffer.from((body.length + 4).toString(16).padStart(4, "0")),
      body,
    ]);
  };
  const FLUSH = Buffer.from("0000");
  const send = (...parts) => process.stdout.write(Buffer.concat(parts));
  let stage = "hello";
  let request = [];
  let content = [];
  const flush = () => {
    if (stage === "hello") {
      send(line("git-filter-server\n"), line("version=2\n"), FLUSH);
      stage = "capabilities";
    } else if (stage === "capabilities") {
      send(line("capability=clean\n"), line("capability=smudge\n"), FLUSH);
      stage = "headers";
    } else if (stage === "headers") {
      stage = "content";
    } else {
      const command = request
        .find((p) => p.startsWith("command="))
        .slice(8)
        .trim();
      const out = Buffer.from(
        convert(command, Buffer.concat(content).toString()),
      );
      send(line("status=success\n"), FLUSH);
      if (out.length) send(line(out.toString()));
      send(FLUSH, FLUSH);
      request = [];
      content = [];
      stage = "headers";
    }
  };
  process.stdin.on("data", (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 4) {
      const size = parseInt(pending.subarray(0, 4).toString(), 16);
      if (size === 0) {
        pending = pending.subarray(4);
        flush();
        continue;
      }
      if (pending.length < size) return;
      const body = pending.subarray(4, size);
      pending = pending.subarray(size);
      if (stage === "content") content.push(body);
      else if (stage === "headers") request.push(body.toString());
    }
  });
}
`;

/** A folder holding a `git-lfs` program, to put first on PATH. */
export function fakeGitLfs() {
  const bin = mkdtempSync(join(tmpdir(), "nodrail-git-lfs-"));
  const program = join(bin, "git-lfs.cjs");
  writeFileSync(program, PROGRAM);
  writeFileSync(
    join(bin, "git-lfs"),
    `#!/bin/sh\nexec '${process.execPath}' '${program}' "$@"\n`,
    { mode: 0o755 },
  );
  return bin;
}
