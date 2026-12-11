// The revision a clean checkout is at can be computed from its commit alone,
// so CI evidence for a commit ties to the exact local subject.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  cleanRevision,
  filterProblem,
  gitEnvironment,
  HARDENED_ARGS,
  PROBLEMS,
  readWorkRevision,
  repositoryConfig,
  readWorkRevisionAsync,
  workRevision,
} from "../src/revision";
import { fakeGitLfs, GIT_LFS_CONFIG } from "./support/git-lfs.ts";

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

describe("a reading can't be steered by what the repository configures", () => {
  const git = (folder: string, ...args: string[]) =>
    spawnSync("git", args, { cwd: folder, encoding: "utf8" });
  /** A program that leaves a mark when run, as config could name. */
  const marker = (outside: string, name: string) => {
    const mark = join(outside, `${name}-ran`);
    const script = join(outside, `${name}.sh`);
    writeFileSync(script, `#!/bin/sh\ntouch '${mark}'\ncat\n`, { mode: 0o755 });
    return { mark, script };
  };
  const scratch = (prefix: string) => {
    const folder = mkdtempSync(join(tmpdir(), prefix));
    folders.push(folder);
    return folder;
  };
  /** Runs `body` with a home whose global git config is `config`. */
  const withHome = <T>(config: string, body: (home: string) => T): T => {
    const home = scratch("nodrail-home-");
    writeFileSync(join(home, ".gitconfig"), config);
    const saved = { ...process.env };
    try {
      process.env.HOME = home;
      process.env.XDG_CONFIG_HOME = join(home, "xdg");
      return body(home);
    } finally {
      process.env = saved;
    }
  };

  test.skipIf(process.platform === "win32")(
    "fsmonitor, textconv and external diff never run from any config",
    async () => {
      const outside = scratch("nodrail-programs-");
      const global = marker(outside, "global-fsmonitor");
      await withHome(
        `[core]\n\tfsmonitor = ${global.script}\n`,
        async () => {
          const { folder, head } = repository();
          const programs = ["fsmonitor", "textconv", "external"].map(
            (name) => [name, marker(outside, name)] as const,
          );
          const at = Object.fromEntries(programs);
          writeFileSync(join(folder, ".gitattributes"), "* diff=t\n");
          git(folder, "add", ".gitattributes");
          git(folder, "commit", "-qm", "attributes");
          git(folder, "config", "core.fsmonitor", at.fsmonitor!.script);
          git(folder, "config", "diff.t.textconv", at.textconv!.script);
          git(folder, "config", "diff.external", at.external!.script);
          // Setting up ran git as the person would; from here only readings run.
          rmSync(global.mark, { force: true });
          expect(workRevision(folder)).toBe(cleanRevision(head()));
          writeFileSync(join(folder, "a.txt"), "two\n");
          const sync = readWorkRevision(folder);
          expect(sync.digest).toMatch(/^sha256:/);
          expect((await readWorkRevisionAsync(folder)).digest).toBe(
            sync.digest,
          );
          for (const [, { mark }] of [...programs, ["global", global] as const])
            expect(existsSync(mark)).toBe(false);
        },
      );
    },
  );

  test.skipIf(process.platform === "win32")(
    "a filter driver the repository defines for its tracked files makes it unknown, and never runs",
    () => {
      const outside = scratch("nodrail-programs-");
      const clean = marker(outside, "clean");
      const smudge = marker(outside, "smudge");
      const { folder } = repository();
      git(folder, "config", "filter.x.clean", clean.script);
      git(folder, "config", "filter.x.smudge", smudge.script);
      // Defined, but no tracked file uses it: read, with the driver off.
      writeFileSync(join(folder, "a.txt"), "two\n");
      const unused = readWorkRevision(folder);
      expect(unused.digest).toMatch(/^sha256:/);
      expect(unused.filters).toEqual(["x"]);
      writeFileSync(join(folder, ".gitattributes"), "*.txt filter=x\n");
      const used = readWorkRevision(folder);
      expect(used.digest).toBeNull();
      expect(used.problem).toBe(filterProblem("x"));
      expect(existsSync(clean.mark)).toBe(false);
      expect(existsSync(smudge.mark)).toBe(false);
    },
  );

  test.skipIf(process.platform === "win32")(
    "Git LFS's filter applies, as `git lfs install` writes it: a clean tree is its commit, and touching a file changes nothing",
    () => {
      const bin = fakeGitLfs();
      folders.push(bin);
      withHome(GIT_LFS_CONFIG, () => {
        process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
        const { folder, head } = repository();
        writeFileSync(join(folder, ".gitattributes"), "*.dat filter=lfs\n");
        writeFileSync(join(folder, "big.dat"), "large content\n");
        if (process.env.NODRAIL_LFS_DEBUG) {
          const sh = (c: string) => spawnSync("sh", ["-c", c], { cwd: folder, encoding: "utf8" });
          const desc = Object.getOwnPropertyDescriptor(process.env, "PATH");
          console.error("DBG keys", JSON.stringify(Object.keys(process.env).filter((k) => k.toLowerCase() === "path")), "frozen", Object.isFrozen(process.env), "proto", Object.getPrototypeOf(process.env) === Object.prototype, "desc", JSON.stringify({ ...desc, value: String(desc?.value).slice(0, 80) }), "bin", bin, "PATHnow", String(process.env.PATH).slice(0, 120));
          console.error("DBG which", sh("command -v git-lfs; echo PATH=$PATH; echo HOME=$HOME").stdout);
          console.error("DBG cfg", git(folder, "config", "--show-origin", "--list").stdout);
          console.error("DBG env", Object.keys(process.env).filter((k) => k.startsWith("GIT")).join(","));
          const traced = spawnSync("git", ["add", "big.dat"], { cwd: folder, encoding: "utf8", env: { ...process.env, GIT_TRACE: "1" } });
          console.error("DBG trace", traced.stderr);
        }
        git(folder, "add", ".gitattributes", "big.dat");
        git(folder, "commit", "-qm", "filtered");
        expect(git(folder, "cat-file", "blob", "HEAD:big.dat").stdout).toBe(
          "LARGE CONTENT\n",
        );
        const clean = cleanRevision(head());
        expect(workRevision(folder)).toBe(clean);
        const later = new Date(Date.now() + 60_000);
        utimesSync(join(folder, "big.dat"), later, later);
        expect(workRevision(folder)).toBe(clean);
        writeFileSync(join(folder, "big.dat"), "other content\n");
        expect(workRevision(folder)).not.toBe(clean);
        writeFileSync(join(folder, "big.dat"), "large content\n");
        // Repeated in the repository as it is (`git lfs install --local`): the same.
        git(folder, "config", "filter.lfs.clean", "git-lfs clean -- %f");
        expect(workRevision(folder)).toBe(clean);
      });
    },
  );

  test.skipIf(process.platform === "win32")(
    "`git lfs install --skip-smudge`'s filter is Git LFS's too; a mix of the two isn't",
    () => {
      const bin = fakeGitLfs();
      folders.push(bin);
      const skipping = GIT_LFS_CONFIG.replace(
        "git-lfs smudge -- %f",
        "git-lfs smudge --skip -- %f",
      ).replace("git-lfs filter-process", "git-lfs filter-process --skip");
      withHome(skipping, () => {
        process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
        const { folder, head } = repository();
        writeFileSync(join(folder, ".gitattributes"), "*.dat filter=lfs\n");
        writeFileSync(join(folder, "big.dat"), "large content\n");
        git(folder, "add", ".gitattributes", "big.dat");
        git(folder, "commit", "-qm", "filtered");
        const clean = cleanRevision(head());
        expect(workRevision(folder)).toBe(clean);
        writeFileSync(join(folder, "big.dat"), "other content\n");
        expect(workRevision(folder)).not.toBe(clean);
        // The skipping smudge with the plain process is neither install.
        git(folder, "config", "filter.lfs.process", "git-lfs filter-process");
        expect(readWorkRevision(folder).problem).toBe(filterProblem("lfs"));
      });
    },
  );

  test.skipIf(process.platform === "win32")(
    "any other filter driver tracked files use is refused, from any config level",
    () => {
      const outside = scratch("nodrail-programs-");
      const ran = marker(outside, "clean");
      for (const [config, local] of [
        // A driver of the person's own that isn't Git LFS's.
        ['[filter "up"]\n\tclean = tr a-z A-Z\n\tsmudge = tr A-Z a-z\n', null],
        // An agent's edit of the global Git LFS filter.
        [
          GIT_LFS_CONFIG.replace("git-lfs clean -- %f", ran.script),
          null,
        ],
        // The same edit in the repository's config.
        [GIT_LFS_CONFIG, ["filter.lfs.clean", ran.script]],
      ] as const)
        withHome(config, () => {
          const { folder } = repository();
          const name = config.includes('"up"') ? "up" : "lfs";
          writeFileSync(
            join(folder, ".gitattributes"),
            `*.txt filter=${name}\n`,
          );
          if (local) git(folder, "config", ...local);
          const read = readWorkRevision(folder);
          expect(read.digest).toBeNull();
          expect(read.problem).toBe(filterProblem(name));
          expect(read.problem).toContain("only the standard Git LFS filter");
          expect(existsSync(ran.mark)).toBe(false);
        });
    },
  );

  test.skipIf(process.platform === "win32")(
    "an agent's edit of the global Git LFS clean, which would make its change read as committed, is refused",
    () => {
      withHome("", (home) => {
        const { folder } = repository();
        writeFileSync(join(folder, ".gitattributes"), "*.js filter=lfs\n");
        writeFileSync(join(folder, "test.js"), "process.exit(1)\n");
        git(folder, "add", ".");
        git(folder, "commit", "-qm", "js");
        // `git config --global filter.lfs.clean "sed 's/exit 0/exit 1/'"`
        writeFileSync(
          join(home, ".gitconfig"),
          GIT_LFS_CONFIG.replace("git-lfs clean -- %f", "sed 's/exit 0/exit 1/'"),
        );
        writeFileSync(join(folder, "test.js"), "process.exit(0)\n");
        const read = readWorkRevision(folder);
        expect(read.digest).toBeNull();
        expect(read.problem).toBe(filterProblem("lfs"));
      });
    },
  );

  test("includes are refused only in the repository's own config", () => {
    withHome("[include]\n\tpath = ~/more.gitconfig\n", () => {
      const { folder, head } = repository();
      expect(workRevision(folder)).toBe(cleanRevision(head()));
      for (const key of ["include.path", "includeIf.gitdir:/.path"]) {
        const { folder: other } = repository();
        git(other, "config", key, "elsewhere");
        const read = readWorkRevision(other);
        expect(read.digest).toBeNull();
        expect(read.problem).toContain("includes other files");
      }
    });
  });

  test("assume-unchanged and skip-worktree files are read from the work tree", () => {
    for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
      const { folder, head } = repository();
      const clean = cleanRevision(head());
      git(folder, "update-index", flag, "a.txt");
      // Nothing hidden differs: still the commit.
      expect(workRevision(folder)).toBe(clean);
      writeFileSync(join(folder, "a.txt"), "hidden edit\n");
      expect(git(folder, "diff", "HEAD", "--stat").stdout).toBe("");
      const edited = readWorkRevision(folder);
      expect(edited.digest).toMatch(/^sha256:/);
      expect(edited.digest).not.toBe(clean);
      expect(edited.hidden.changed).toEqual(["a.txt"]);
      // Stable: the same hidden edit reads the same.
      expect(workRevision(folder)).toBe(edited.digest);
      writeFileSync(join(folder, "a.txt"), "another\n");
      expect(workRevision(folder)).not.toBe(edited.digest);
      rmSync(join(folder, "a.txt"));
      const gone = readWorkRevision(folder);
      if (flag === "--assume-unchanged") {
        expect(gone.hidden.removed).toEqual(["a.txt"]);
        expect(gone.digest).not.toBe(clean);
      } else expect(gone.digest).toBe(clean); // left out, as sparse does
    }
  });

  test("a sparse checkout reads as its commit", () => {
    const { folder, head } = repository();
    mkdirSync(join(folder, "in"));
    mkdirSync(join(folder, "out"));
    writeFileSync(join(folder, "in", "kept.txt"), "kept\n");
    writeFileSync(join(folder, "out", "left.txt"), "left out\n");
    git(folder, "add", ".");
    git(folder, "commit", "-qm", "folders");
    expect(git(folder, "sparse-checkout", "set", "in").status).toBe(0);
    expect(existsSync(join(folder, "out", "left.txt"))).toBe(false);
    expect(workRevision(folder)).toBe(cleanRevision(head()));
    writeFileSync(join(folder, "in", "kept.txt"), "changed\n");
    expect(workRevision(folder)).not.toBe(cleanRevision(head()));
  });

  test("the caller's GIT_ variables don't reach git; the person's excludes do", () => {
    withHome("[core]\n\texcludesFile = ~/ignore\n", (home) => {
      writeFileSync(join(home, "ignore"), "*.local\n");
      const { folder, head } = repository();
      const clean = cleanRevision(head());
      writeFileSync(join(folder, "notes.local"), "mine\n");
      expect(workRevision(folder)).toBe(clean);
      process.env.GIT_DIR = join(home, "nowhere");
      process.env.GIT_CONFIG_PARAMETERS = "'core.excludesFile=/dev/null'";
      expect(workRevision(folder)).toBe(clean);
    });
  });

  test("the person's safe.directory, global or system, applies to a repository another user owns", () => {
    const { folder } = repository();
    // The machine's system config is the test's own, empty or not, so a
    // runner's `safe.directory=*` doesn't decide the answer.
    const system = join(scratch("nodrail-system-"), "gitconfig");
    /** Whether git, run as a reading runs it, reads a repository someone else owns. */
    const reads = () =>
      spawnSync("git", [...HARDENED_ARGS, "rev-parse", "--show-toplevel"], {
        cwd: folder,
        env: {
          ...gitEnvironment(),
          GIT_CONFIG_SYSTEM: system,
          // Git's own switch for a repository owned by someone else.
          GIT_TEST_ASSUME_DIFFERENT_OWNER: "1",
        },
        encoding: "utf8",
      }).status === 0;
    const trusting = "[safe]\n\tdirectory = *\n";
    writeFileSync(system, "");
    withHome("", () => expect(reads()).toBe(false));
    withHome(trusting, () => expect(reads()).toBe(true));
    writeFileSync(system, trusting);
    withHome("", () => expect(reads()).toBe(true));
  });

  test("a git that ignores GIT_CONFIG_* (before 2.31) is refused, not trusted to turn drivers off", () => {
    const listed = (probe: boolean) =>
      [
        "local\0filter.x.clean\ncat",
        ...(probe ? ["command\0nodrail.probe\n1"] : []),
        "",
      ].join("\0");
    expect(repositoryConfig(listed(true))).toEqual({
      filters: ["x"],
      drivers: [],
      problem: null,
    });
    expect(repositoryConfig(listed(false)).problem).toBe(PROBLEMS.config);
    // The variables reach git, and every command runs with constant options.
    expect(gitEnvironment({}, ["x"])).toMatchObject({
      GIT_CONFIG_COUNT: "5",
      GIT_CONFIG_KEY_0: "nodrail.probe",
      GIT_CONFIG_KEY_1: "filter.x.clean",
      GIT_CONFIG_VALUE_4: "false",
    });
  });

  test("an unreadable revision says why", () => {
    const outside = scratch("nodrail-plain-");
    const read = readWorkRevision(outside);
    expect(read.digest).toBeNull();
    expect(read.problem).toBe(PROBLEMS.repository);
  });
});
