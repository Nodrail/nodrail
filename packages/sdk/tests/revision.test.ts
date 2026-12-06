// The revision a clean checkout is at can be computed from its commit alone,
// so CI evidence for a commit ties to the exact local subject.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  cleanRevision,
  readWorkRevision,
  readWorkRevisionAsync,
  workRevision,
} from "../src/revision";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

function repository() {
  const folder = mkdtempSync(join(tmpdir(), "nodrail-revision-"));
  folders.push(folder);
  const git = (...args: string[]) =>
    spawnSync("git", args, { cwd: folder, encoding: "utf8" }).stdout.trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(folder, "a.txt"), "one\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "one");
  return { folder, head: () => git("rev-parse", "HEAD") };
}

describe("cleanRevision", () => {
  test("equals workRevision on a clean checkout of that commit", () => {
    const { folder, head } = repository();
    expect(workRevision(folder)).toMatch(/^sha256:/);
    expect(workRevision(folder)).toBe(cleanRevision(head()));
  });

  test("an untracked file or a tracked change makes the work differ from the commit", () => {
    const { folder, head } = repository();
    writeFileSync(join(folder, "b.txt"), "new\n");
    const untracked = workRevision(folder);
    // Read, not unknown: untracked files are hashed by content.
    expect(untracked).toMatch(/^sha256:/);
    expect(untracked).not.toBe(cleanRevision(head()));
    writeFileSync(join(folder, "b.txt"), "newer\n");
    expect(workRevision(folder)).toMatch(/^sha256:/);
    expect(workRevision(folder)).not.toBe(untracked);
    rmSync(join(folder, "b.txt"));
    writeFileSync(join(folder, "a.txt"), "two\n");
    expect(workRevision(folder)).not.toBe(cleanRevision(head()));
  });

  test("a folder below the top reads the whole work tree's revision", () => {
    const { folder } = repository();
    mkdirSync(join(folder, "sub"));
    writeFileSync(join(folder, "sub", "new.txt"), "in sub\n");
    writeFileSync(join(folder, "top.txt"), "at top\n");
    const whole = workRevision(folder);
    expect(whole).toMatch(/^sha256:/);
    expect(workRevision(join(folder, "sub"))).toBe(whole);
    // An untracked file outside the folder still counts.
    rmSync(join(folder, "top.txt"));
    expect(workRevision(join(folder, "sub"))).not.toBe(whole);
  });

  test("only a full lowercase commit id has a revision", () => {
    expect(cleanRevision("abc123")).toBeNull();
    expect(cleanRevision("A".repeat(40))).toBeNull();
    expect(cleanRevision(`${"a".repeat(40)}\n`)).toBeNull();
    expect(cleanRevision("a".repeat(40))).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(cleanRevision("a".repeat(64))).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

describe("a reading can't be steered by git config or the index", () => {
  const git = (folder: string, ...args: string[]) =>
    spawnSync("git", args, { cwd: folder, encoding: "utf8" });
  /** A program that leaves a mark when run, as config could name. */
  const marker = (outside: string, name: string) => {
    const mark = join(outside, `${name}-ran`);
    const script = join(outside, `${name}.sh`);
    writeFileSync(script, `#!/bin/sh\ntouch '${mark}'\ncat\n`, { mode: 0o755 });
    return { mark, script };
  };

  test.skipIf(process.platform === "win32")(
    "fsmonitor, textconv, external diff and filter drivers never run, and content is compared as stored",
    async () => {
      const { folder, head } = repository();
      const outside = mkdtempSync(join(tmpdir(), "nodrail-programs-"));
      folders.push(outside);
      const programs = [
        "fsmonitor",
        "textconv",
        "external",
        "clean",
        "smudge",
      ].map((name) => [name, marker(outside, name)] as const);
      const at = Object.fromEntries(programs);
      writeFileSync(join(folder, ".gitattributes"), "* filter=x diff=t\n");
      git(folder, "add", ".gitattributes");
      git(folder, "commit", "-qm", "attributes");
      git(folder, "config", "core.fsmonitor", at.fsmonitor!.script);
      git(folder, "config", "diff.t.textconv", at.textconv!.script);
      git(folder, "config", "diff.external", at.external!.script);
      git(folder, "config", "filter.x.clean", at.clean!.script);
      git(folder, "config", "filter.x.smudge", at.smudge!.script);
      expect(workRevision(folder)).toBe(cleanRevision(head()));
      writeFileSync(join(folder, "a.txt"), "two\n");
      const sync = readWorkRevision(folder);
      expect(sync.digest).toMatch(/^sha256:/);
      expect(sync.filters).toEqual(["x"]);
      expect((await readWorkRevisionAsync(folder)).digest).toBe(sync.digest);
      for (const [, { mark }] of programs) expect(existsSync(mark)).toBe(false);
    },
  );

  test("assume-unchanged, skip-worktree, sparse checkout and config includes make it unknown", () => {
    for (const [setup, problem] of [
      [
        (f: string) => git(f, "update-index", "--assume-unchanged", "a.txt"),
        "assume-unchanged",
      ],
      [
        (f: string) => git(f, "update-index", "--skip-worktree", "a.txt"),
        "skip-worktree",
      ],
      [
        (f: string) => git(f, "config", "core.sparseCheckout", "true"),
        "sparse checkout",
      ],
      [
        (f: string) => git(f, "config", "include.path", "elsewhere"),
        "includes other files",
      ],
      [
        (f: string) => git(f, "config", "includeIf.gitdir:/.path", "elsewhere"),
        "includes other files",
      ],
    ] as const) {
      const { folder } = repository();
      setup(folder);
      const read = readWorkRevision(folder);
      expect(read.digest).toBeNull();
      expect(read.problem).toContain(problem);
    }
  });

  test("the caller's GIT_ variables and the person's global config don't reach git", () => {
    const { folder, head } = repository();
    const clean = cleanRevision(head());
    const home = mkdtempSync(join(tmpdir(), "nodrail-home-"));
    folders.push(home);
    writeFileSync(
      join(home, ".gitconfig"),
      "[core]\n\tfsmonitor = /bin/false-not-here\n",
    );
    const saved = { ...process.env };
    try {
      process.env.HOME = home;
      process.env.GIT_DIR = join(home, "nowhere");
      process.env.GIT_CONFIG_PARAMETERS =
        "'core.fsmonitor=/bin/false-not-here'";
      expect(workRevision(folder)).toBe(clean);
    } finally {
      process.env = saved;
    }
  });
});
