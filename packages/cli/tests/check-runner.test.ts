// The check runner (`nodrail mcp --allow-checks`): it runs only what the
// locked nodrail.yaml declares, in a clean copy of the observed revision,
// kills a check's whole process tree, and records a generic observation the
// team's contract maps; only its own events count for a check's evidence.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join, posix, win32 } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  onTestFinished,
  test,
} from "vitest";
import { cleanRevision, filterProblem } from "@nodrail/sdk/revision";
import {
  checksDirectory,
  ledgerDirectory,
  readEvidence,
  recordEvidence,
} from "@nodrail/sdk/ledger";
import {
  insideTree,
  linkStaysInside,
  pathInTree,
} from "../src/mcp/check-copy.ts";
import { OUTPUT_TAIL_BYTES, treeKill } from "../src/mcp/check-process.ts";
import { serverFor } from "../src/mcp/main.ts";
import { definitionOf } from "../src/project/check-result.ts";
import { fakeGitLfs, GIT_LFS_CONFIG } from "../../sdk/tests/support/git-lfs.ts";
import { projectFolder } from "./support/project-folder.ts";

const node = JSON.stringify(process.execPath);

// A home of the tests' own: the checks folder (~/.nodrail/checks) and the
// global git config are there, never the person's.
const savedEnv = { ...process.env };
let testHome = "";
beforeAll(() => {
  testHome = mkdtempSync(join(tmpdir(), "nodrail-checks-home-"));
  process.env.HOME = testHome;
  process.env.XDG_CONFIG_HOME = join(testHome, "xdg");
});
afterAll(() => {
  // In place: a replaced process.env isn't what Node 24 gives a child
  // spawned without `env`.
  for (const key of Object.keys(process.env))
    if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  rmSync(testHome, { recursive: true, force: true });
});
/** Sets the tests' global git config for one test. */
function globalGitConfig(text: string) {
  writeFileSync(join(testHome, ".gitconfig"), text);
  onTestFinished(() => rmSync(join(testHome, ".gitconfig"), { force: true }));
}

/** A policy whose contract and gate read the observation itself. */
const OBSERVED = (names: string[], extra = "") => `- required_engine_version: 6
- contracts:
    shapes:
      check-run:
        properties:
          exit_code: { type: integer }
    evidence:
${names
  .map(
    (name) => `      ${name}:
        shape: check-run
        producers: [{ class: runtime-observed }]
        subject: revision`,
  )
  .join("\n")}
- gate: Checked before deploying
  command: { prefix: deploy }
  requires:
${names
  .map(
    (name) =>
      `    - { evidence: ${name}, authority: runtime-observed, subject: revision, where: { exit_code: 0 } }`,
  )
  .join("\n")}
  otherwise: deny
${extra}`;

const manifest = (checks: string) => `kind: nodrail.project/v1
imports: ["./policy.yaml"]
checks:
${checks}`;

/** A project with these files, its policy locked and committed. */
/** Commits everything in the folder. */
function commit(cwd: string) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd });
  git("add", "--all");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=user@example.com",
    "commit",
    "-qm",
    "more",
  );
}

/** The copies this process left in the checks folder. */
const copiesLeft = () =>
  existsSync(checksDirectory())
    ? readdirSync(checksDirectory()).filter((name) =>
        name.startsWith(`${process.pid}-`),
      )
    : [];

async function lockedProject(files: Record<string, string>) {
  const project = projectFolder(files);
  onTestFinished(() => {
    rmSync(project.cwd, { recursive: true, force: true });
    rmSync(project.home, { recursive: true, force: true });
  });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: project.cwd });
  git("init", "--quiet");
  const lock = await project.run("policy", "lock");
  expect(lock, lock.out + lock.err).toMatchObject({ code: 0 });
  git("add", "--all");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=user@example.com",
    "commit",
    "-qm",
    "checks",
  );
  return project;
}

async function clientOf(server: Awaited<ReturnType<typeof serverFor>>) {
  const client = new Client({ name: "test", version: "1" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  onTestFinished(() => client.close());
  const call = async (name: string) => {
    const result = await client.callTool({
      name: "nodrail_run_check",
      arguments: { name },
    });
    const [first] = result.content as { text: string }[];
    return {
      isError: Boolean(result.isError),
      text: first?.text ?? "",
      json: () => JSON.parse(first?.text ?? "null") as Record<string, any>,
    };
  };
  return { client, call };
}

const checksServer = (project: { cwd: string; home: string }) =>
  serverFor(["--allow-checks"], {}, { cwd: project.cwd, home: project.home });

describe("what the check runner registers", () => {
  test("refuses a nodrail.yaml that differs from its lock", async () => {
    const project = await lockedProject({
      "nodrail.yaml": manifest(
        `  typecheck:\n    command: [${node}, "-e", "process.exit(1)"]\n`,
      ),
      "policy.yaml": OBSERVED(["typecheck"]),
    });
    // An edited command, never locked: not even once committed.
    project.write(
      "nodrail.yaml",
      project.read("nodrail.yaml").replace("exit(1)", "exit(0)"),
    );
    await expect(checksServer(project)).rejects.toThrow(
      "refuses nodrail.yaml: it isn't committed as it is",
    );
    commit(project.cwd);
    await expect(checksServer(project)).rejects.toThrow(
      "nodrail.yaml changed since it was locked",
    );
  });

  test("refuses a manifest and lock that are locked but not committed", async () => {
    const project = await lockedProject({
      "nodrail.yaml": manifest(
        `  typecheck:\n    command: [${node}, "-e", "process.exit(1)"]\n`,
      ),
      "policy.yaml": OBSERVED(["typecheck"]),
    });
    project.write(
      "nodrail.yaml",
      project.read("nodrail.yaml").replace("exit(1)", "exit(0)"),
    );
    expect((await project.run("policy", "lock")).code).toBe(0);
    await expect(checksServer(project)).rejects.toThrow(
      "isn't committed as it is",
    );
    commit(project.cwd);
    await expect(checksServer(project)).resolves.toBeDefined();
  });

  test("refuses a nodrail.yaml or lock that is a link", async () => {
    const project = await lockedProject({
      "nodrail.yaml": manifest(
        `  typecheck:\n    command: [${node}, "-e", "process.exit(0)"]\n`,
      ),
      "policy.yaml": OBSERVED(["typecheck"]),
    });
    const outside = mkdtempSync(join(tmpdir(), "nodrail-outside-"));
    onTestFinished(() => rmSync(outside, { recursive: true, force: true }));
    for (const file of ["nodrail.yaml", "nodrail.lock.yaml"]) {
      // The same bytes, so only the link is wrong.
      renameSync(join(project.cwd, file), join(outside, file));
      symlinkSync(join(outside, file), join(project.cwd, file));
      await expect(checksServer(project)).rejects.toThrow(
        `--allow-checks refuses ${file}: it is a link`,
      );
      rmSync(join(project.cwd, file));
      renameSync(join(outside, file), join(project.cwd, file));
    }
    await expect(checksServer(project)).resolves.toBeDefined();
  });

  test("refuses a project outside a git work tree", async () => {
    const project = projectFolder({
      "nodrail.yaml": manifest(
        `  typecheck:\n    command: [${node}, "-e", "process.exit(0)"]\n`,
      ),
      "policy.yaml": OBSERVED(["typecheck"]),
    });
    onTestFinished(() => rmSync(project.cwd, { recursive: true, force: true }));
    expect((await project.run("policy", "lock")).code).toBe(0);
    await expect(checksServer(project)).rejects.toThrow(
      "needs a git work tree",
    );
  });
});

describe("a clean copy of the observed revision", () => {
  test("a file planted where git ignores it can't fake a run", async () => {
    const project = await lockedProject({
      ".gitignore": "node_modules/\n",
      "nodrail.yaml": manifest(
        `  unit:\n    command: [${node}, node_modules/runner/run.mjs]\n`,
      ),
      "policy.yaml": OBSERVED(["unit"]),
    });
    // An agent with only Write could put this here.
    project.write("node_modules/runner/run.mjs", "process.exit(0);\n");
    const { call } = await clientOf(await checksServer(project));
    const answer = (await call("unit")).json();
    expect(answer.observed.exit_code).not.toBe(0);
    expect((await project.run("evidence", "show", "unit")).out).toContain(
      "not met",
    );
  });

  test("runs on the uncommitted and untracked work, and binds the result to it", async () => {
    const project = await lockedProject({
      "nodrail.yaml": manifest(
        `  unit:\n    command: [${node}, "-e", "const fs = require('fs'); process.exit(fs.readFileSync('src/a.txt', 'utf8') === 'two' && fs.existsSync('src/new.txt') && !fs.existsSync('gone.txt') ? 0 : 3)"]\n`,
      ),
      "policy.yaml": OBSERVED(["unit"]),
      "src/a.txt": "one",
      "gone.txt": "x",
    });
    project.write("src/a.txt", "two");
    project.write("src/new.txt", "new");
    rmSync(join(project.cwd, "gone.txt"));
    const { call } = await clientOf(await checksServer(project));
    expect((await call("unit")).json()).toMatchObject({
      recorded: true,
      observed: { exit_code: 0 },
    });
    expect((await project.run("evidence", "show", "unit")).out).toContain(
      "met here",
    );
    // The copy is gone; git never knew of it.
    expect(copiesLeft()).toEqual([]);
    const worktrees = execFileSync("git", ["worktree", "list"], {
      cwd: project.cwd,
      encoding: "utf8",
    });
    expect(worktrees.trim().split("\n")).toHaveLength(1);
  });

  test("a declared setup runs in the copy first, and may only add files", async () => {
    const make = `const fs = require('fs'); fs.mkdirSync('node_modules/runner', { recursive: true }); fs.writeFileSync('node_modules/runner/run.mjs', 'process.exit(0);')`;
    const project = await lockedProject({
      ".gitignore": "node_modules/\n",
      "src.txt": "source",
      "nodrail.yaml": manifest(
        [
          `  unit:`,
          `    command: [${node}, node_modules/runner/run.mjs]`,
          `    setup: { command: [${node}, "-e", ${JSON.stringify(make)}] }`,
          `  dirty:`,
          `    command: [${node}, "-e", "process.exit(0)"]`,
          `    setup: { command: [${node}, "-e", "require('fs').writeFileSync('src.txt', 'rewritten')"] }`,
          `  broken:`,
          `    command: [${node}, "-e", "process.exit(0)"]`,
          `    setup: { command: [${node}, "-e", "console.error('no network'); process.exit(4)"] }`,
          ``,
        ].join("\n"),
      ),
      "policy.yaml": OBSERVED(["unit", "dirty", "broken"]),
    });
    const { call } = await clientOf(await checksServer(project));
    expect((await call("unit")).json()).toMatchObject({
      recorded: true,
      observed: { exit_code: 0 },
      validation: { state: "valid" },
    });
    // The live checkout never got what setup made.
    expect(existsSync(join(project.cwd, "node_modules"))).toBe(false);
    // A setup that changes the work makes the check about something else.
    expect((await call("dirty")).json()).toMatchObject({
      recorded: false,
      reason: expect.stringContaining("Setup may only add files"),
    });
    expect((await call("broken")).json()).toMatchObject({
      recorded: false,
      setup: { exit_code: 4, output: { stderr: "no network\n" } },
    });
    const ledger = ledgerDirectory(project.cwd, {});
    expect(readEvidence(ledger, "unit")).toHaveLength(1);
    expect(readEvidence(ledger, "dirty")).toHaveLength(0);
    expect(readEvidence(ledger, "broken")).toHaveLength(0);
  });
});

describe("a check's processes", () => {
  test.skipIf(process.platform === "win32")(
    "a timeout kills the check's whole process group, grandchildren included",
    async () => {
      const marks = mkdtempSync(join(tmpdir(), "nodrail-group-"));
      onTestFinished(() => rmSync(marks, { recursive: true, force: true }));
      const pidFile = join(marks, "grandchild.pid");
      const late = join(marks, "late.txt");
      // The grandchild records its pid, then writes `late` if it survives.
      // Both scripts are constant: the paths reach them as arguments.
      const grandchild =
        "const [pid, late] = process.argv.slice(1); require('fs').writeFileSync(pid, String(process.pid)); setTimeout(() => require('fs').writeFileSync(late, 'alive'), 2500)";
      const parent =
        "require('child_process').spawn(process.execPath, ['-e', ...process.argv.slice(1)], { stdio: 'ignore' }); setInterval(() => {}, 1000)";
      const argv = [parent, grandchild, pidFile, late].map((value) =>
        JSON.stringify(value),
      );
      const project = await lockedProject({
        "nodrail.yaml": manifest(
          `  hang:\n    command: [${node}, "-e", ${argv.join(", ")}]\n    timeout_seconds: 1\n`,
        ),
        "policy.yaml": OBSERVED(["hang"]),
      });
      const { call } = await clientOf(await checksServer(project));
      const answer = (await call("hang")).json();
      expect(answer).toMatchObject({ timed_out: true, recorded: true });
      expect(answer.observed.exit_code).toBe(128 + 9);
      const pid = Number(readFileSync(pidFile, "utf8"));
      expect(() => process.kill(pid, 0)).toThrow();
      await new Promise((resolve) => setTimeout(resolve, 3000));
      expect(existsSync(late)).toBe(false);
    },
    15_000,
  );

  test("the tree kill is a process group on POSIX and taskkill /T /F on Windows", () => {
    expect(treeKill(42, "linux", {})).toEqual({ group: 42 });
    expect(treeKill(42, "darwin", {})).toEqual({ group: 42 });
    expect(treeKill(42, "win32", { SystemRoot: "C:\\Windows" })).toEqual({
      command: "C:\\Windows\\System32\\taskkill.exe",
      args: ["/PID", "42", "/T", "/F"],
    });
    // Never a relative SystemRoot.
    expect(treeKill(42, "win32", { SystemRoot: "Windows" })).toMatchObject({
      command: "taskkill.exe",
    });
  });

  test("the agent gets a capped, redacted tail of the output; the ledger never does", async () => {
    const noisy = `console.log('x'.repeat(${OUTPUT_TAIL_BYTES * 2})); console.log('API_TOKEN=s3cr3t-value'); console.error('failed: 2 tests'); process.exit(1)`;
    const project = await lockedProject({
      "nodrail.yaml": manifest(
        `  unit:\n    command: [${node}, "-e", ${JSON.stringify(noisy)}]\n`,
      ),
      "policy.yaml": OBSERVED(["unit"]),
    });
    const { call } = await clientOf(await checksServer(project));
    const { output } = (await call("unit")).json();
    expect(output.stderr).toBe("failed: 2 tests\n");
    expect(output.stdout).not.toContain("s3cr3t");
    expect(output.stdout).toContain("API_TOKEN=[redacted]");
    expect(output.stdout.length).toBeLessThanOrEqual(OUTPUT_TAIL_BYTES + 8);
    const ledger = readFileSync(
      join(ledgerDirectory(project.cwd, {}), "evidence", "unit.jsonl"),
      "utf8",
    );
    expect(ledger).not.toContain("failed: 2 tests");
    expect(ledger).not.toContain("xxxx");
  });
});

describe("the team's declarations decide what a run means", () => {
  test("the check records only its observation, mapped as the contract declares", async () => {
    const project = await lockedProject({
      "nodrail.yaml": manifest(
        [
          `  ok:\n    command: [${node}, "-e", "process.exit(0)"]`,
          `  bad:\n    command: [${node}, "-e", "process.exit(2)"]`,
          ``,
        ].join("\n"),
      ),
      "policy.yaml": OBSERVED(["ok", "bad"]),
    });
    const { call } = await clientOf(await checksServer(project));
    for (const name of ["ok", "bad"]) {
      const answer = (await call(name)).json();
      expect(answer).not.toHaveProperty("status");
      expect(answer.validation).toEqual({ state: "valid", issues: [] });
    }
    const ledger = ledgerDirectory(project.cwd, {});
    const [ok] = readEvidence(ledger, "ok");
    expect(ok).toMatchObject({
      producer: { id: "runtime:check" },
      observed: { exit_code: 0, definition: expect.stringMatching(/^sha256:/) },
      value: { exit_code: 0 },
    });
    expect(Object.keys(ok!.value!)).toEqual(["exit_code"]);
    // Valid evidence of a failed run: the gate's where keeps it shut.
    expect((await project.run("evidence", "show", "ok")).out).toContain(
      "met here",
    );
    expect((await project.run("evidence", "show", "bad")).out).toContain(
      "doesn't meet the where conditions",
    );
  });

  test("a contract that declares status keeps working through the check's mapping", async () => {
    const policy = `- required_engine_version: 6
- contracts:
    shapes:
      check-passed:
        properties:
          status: { values: [passed] }
          exit_code: { type: integer, min: 0 }
    evidence:
      typecheck:
        shape: check-passed
        producers: [{ class: runtime-observed }]
        subject: revision
- gate: Checked before deploying
  command: { prefix: deploy }
  requires:
    - { evidence: typecheck, authority: runtime-observed, subject: revision }
  otherwise: deny
`;
    const record = `    record:\n      status: { from: exit_code, map: { "0": passed, "*": failed } }\n`;
    const project = await lockedProject({
      "nodrail.yaml": manifest(
        `  typecheck:\n    command: [${node}, "-e", "process.exit(Number(require('fs').readFileSync('code.txt', 'utf8')))"]\n${record}`,
      ),
      "policy.yaml": policy,
      "code.txt": "1",
    });
    const { call } = await clientOf(await checksServer(project));
    // A failure maps to `failed`, which the contract refuses.
    expect((await call("typecheck")).json()).toMatchObject({
      validation: { state: "invalid", issues: [{ path: "status" }] },
    });
    project.write("code.txt", "0");
    expect((await call("typecheck")).json()).toMatchObject({
      validation: { state: "valid" },
    });
    const ledger = ledgerDirectory(project.cwd, {});
    expect(readEvidence(ledger, "typecheck").at(-1)).toMatchObject({
      value: { status: "passed", exit_code: 0 },
    });
    expect((await project.run("evidence", "show", "typecheck")).out).toContain(
      "met here",
    );
  });

  test("only the check runner's events count for a check's evidence", async () => {
    const project = await lockedProject({
      "nodrail.yaml": manifest(
        `  typecheck:\n    command: [${node}, "-e", "process.exit(0)"]\n`,
      ),
      "policy.yaml": OBSERVED(["typecheck"]),
    });
    // The person's own producer can't make it.
    const ran = await project.run(
      "evidence",
      "run",
      "typecheck",
      "--",
      process.execPath,
      "-e",
      "process.exit(0)",
    );
    expect(ran.code).not.toBe(0);
    expect(ran.err + ran.out).toContain(
      "typecheck counts only when runtime:check records it",
    );
    const ledger = ledgerDirectory(project.cwd, {});
    expect(readEvidence(ledger, "typecheck")).toEqual([]);
    // Nor can an event another local producer wrote, however it got there.
    const { call } = await clientOf(await checksServer(project));
    expect((await call("typecheck")).json()).toMatchObject({ recorded: true });
    const [checked] = readEvidence(ledger, "typecheck");
    expect((await project.run("evidence", "show", "typecheck")).out).toContain(
      "met here",
    );
    recordEvidence(ledger, {
      ...checked!,
      event: randomUUID(),
      producer: { class: "runtime-observed", id: "cli:evidence-run" },
    });
    expect((await project.run("evidence", "show", "typecheck")).out).toContain(
      "was recorded by cli:evidence-run; only runtime:check records it",
    );
  });
});

describe("paths on every platform", () => {
  test("inside the work tree, on POSIX and Windows paths", () => {
    expect(insideTree("/repo", "/repo", posix)).toBe(true);
    expect(insideTree("/repo", "/repo/nodrail.yaml", posix)).toBe(true);
    expect(insideTree("/repo", "/repo/..nodrail/x", posix)).toBe(true);
    expect(insideTree("/repo", "/other/nodrail.yaml", posix)).toBe(false);
    expect(insideTree("/repo", "/repo/../nodrail.yaml", posix)).toBe(false);
    expect(insideTree("/repo", "/repository/x", posix)).toBe(false);
    expect(insideTree("C:\\repo", "C:\\repo\\nodrail.yaml", win32)).toBe(true);
    expect(insideTree("C:\\repo", "c:\\REPO\\nodrail.yaml", win32)).toBe(true);
    expect(insideTree("C:\\repo", "D:\\repo\\nodrail.yaml", win32)).toBe(false);
    expect(insideTree("C:\\repo", "\\\\server\\share\\x", win32)).toBe(false);
    expect(insideTree("C:\\repo", "C:\\other\\x", win32)).toBe(false);
  });

  test("git's top and the folder name one tree on Windows, however each is spelled", () => {
    // What realpath.native does on Windows: long names, the disk's case,
    // `\\` separators; a link resolves to where it points.
    const disk: Record<string, string> = {
      "c:/users/runneradmin/temp/repo": "C:\\Users\\runneradmin\\Temp\\repo",
      "c:/users/runner~1/temp/repo": "C:\\Users\\runneradmin\\Temp\\repo",
      "c:/users/runner~1/temp/repo/nodrail.yaml":
        "C:\\Users\\runneradmin\\Temp\\repo\\nodrail.yaml",
      "c:/users/runneradmin/temp/repo/app/nodrail.yaml":
        "C:\\Users\\runneradmin\\Temp\\repo\\app\\nodrail.yaml",
      "c:/users/runner~1/temp/repo/linked.yaml":
        "C:\\Users\\runneradmin\\Temp\\elsewhere.yaml",
      "c:/users/runner~1/temp/repository/nodrail.yaml":
        "C:\\Users\\runneradmin\\Temp\\repository\\nodrail.yaml",
      "d:/repo/nodrail.yaml": "D:\\repo\\nodrail.yaml",
    };
    const windows = {
      path: win32,
      realpath: (path: string) => {
        const real = disk[path.replaceAll("\\", "/").toLowerCase()];
        if (!real) throw new Error(`ENOENT: ${path}`);
        return real;
      },
    };
    const top = "C:/Users/runneradmin/Temp/repo"; // as git prints it
    expect(
      pathInTree(top, "C:\\Users\\RUNNER~1\\Temp\\repo\\nodrail.yaml", windows),
    ).toBe("nodrail.yaml");
    expect(
      pathInTree(top, "c:\\users\\runner~1\\temp\\repo/nodrail.yaml", windows),
    ).toBe("nodrail.yaml");
    expect(
      pathInTree(
        "C:\\Users\\RUNNER~1\\Temp\\repo",
        "C:/Users/runneradmin/Temp/repo/app\\nodrail.yaml",
        windows,
      ),
    ).toBe("app/nodrail.yaml");
    expect(pathInTree(top, "C:\\Users\\RUNNER~1\\Temp\\repo", windows)).toBe(
      "",
    );
    // Still not looser: a link out, a sibling sharing the prefix, another drive.
    expect(
      pathInTree(top, "C:\\Users\\RUNNER~1\\Temp\\repo\\linked.yaml", windows),
    ).toBeNull();
    expect(
      pathInTree(
        top,
        "C:\\Users\\RUNNER~1\\Temp\\repository\\nodrail.yaml",
        windows,
      ),
    ).toBeNull();
    expect(pathInTree(top, "D:/repo/nodrail.yaml", windows)).toBeNull();
    // Without resolving, the short name reads as outside: what failed before.
    expect(
      insideTree(top, "C:\\Users\\RUNNER~1\\Temp\\repo\\nodrail.yaml", win32),
    ).toBe(false);
  });

  test("the folder and git's top name one tree on this platform", () => {
    const top = realpathSync.native(tmpdir());
    const folder = mkdtempSync(join(tmpdir(), "nodrail-tree-"));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    writeFileSync(join(folder, "nodrail.yaml"), "x");
    expect(pathInTree(top, join(folder, "nodrail.yaml"))).toBe(
      `${basename(folder)}/nodrail.yaml`,
    );
    expect(pathInTree(folder, top)).toBeNull();
  });

  test("a check runs in the copy of the folder the server runs in", async () => {
    const project = projectFolder({
      "app/nodrail.yaml": manifest(
        `  here:\n    command: [${node}, "-e", "process.exit(require('fs').existsSync('marker.txt') ? 0 : 5)"]\n`,
      ),
      "app/policy.yaml": OBSERVED(["here"]),
      "app/marker.txt": "x",
    });
    onTestFinished(() => {
      rmSync(project.cwd, { recursive: true, force: true });
      rmSync(project.home, { recursive: true, force: true });
    });
    const app = join(project.cwd, "app");
    mkdirSync(app, { recursive: true });
    execFileSync("git", ["init", "--quiet"], { cwd: project.cwd });
    expect((await project.runFrom(app, "policy", "lock")).code).toBe(0);
    execFileSync("git", ["add", "--all"], { cwd: project.cwd });
    execFileSync(
      "git",
      ["-c", "user.name=T", "-c", "user.email=t@e", "commit", "-qm", "x"],
      { cwd: project.cwd },
    );
    const { call } = await clientOf(
      await serverFor(["--allow-checks"], {}, { cwd: app, home: project.home }),
    );
    expect((await call("here")).json()).toMatchObject({
      observed: { exit_code: 0 },
    });
  });
});

describe("nothing in the repository's config or index steers the copy", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" });
  /** A program that leaves a mark if anything runs it. */
  const tripwire = () => {
    const folder = mkdtempSync(join(tmpdir(), "nodrail-tripwire-"));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    const mark = join(folder, "ran");
    const script = join(folder, "program.sh");
    writeFileSync(script, `#!/bin/sh\ntouch '${mark}'\ncat\n`, { mode: 0o755 });
    return { mark, script };
  };
  const reads = (expected: string) =>
    `  exact:\n    command: [${node}, "-e", "process.exit(require('fs').readFileSync('a.txt', 'utf8').trim() === '${expected}' ? 0 : 9)"]\n`;

  test.skipIf(process.platform === "win32")(
    "fsmonitor and textconv never run, and the copy holds the work's bytes",
    async () => {
      const program = tripwire();
      const project = await lockedProject({
        ".gitattributes": "a.txt diff=t\n",
        "a.txt": "stored\n",
        "nodrail.yaml": manifest(reads("changed")),
        "policy.yaml": OBSERVED(["exact"]),
      });
      git(project.cwd, "config", "core.fsmonitor", program.script);
      git(project.cwd, "config", "diff.t.textconv", program.script);
      project.write("a.txt", "changed\n");
      const { call } = await clientOf(await checksServer(project));
      expect((await call("exact")).json()).toMatchObject({
        recorded: true,
        observed: { exit_code: 0 },
      });
      expect(existsSync(program.mark)).toBe(false);
    },
  );

  test.skipIf(process.platform === "win32")(
    "a filter driver the repository's own config defines for its files is refused, and never runs",
    async () => {
      const program = tripwire();
      const project = await lockedProject({
        ".gitattributes": "a.txt filter=x\n",
        "a.txt": "stored\n",
        "nodrail.yaml": manifest(reads("stored")),
        "policy.yaml": OBSERVED(["exact"]),
      });
      git(project.cwd, "config", "filter.x.clean", program.script);
      git(project.cwd, "config", "filter.x.smudge", program.script);
      const { call } = await clientOf(await checksServer(project));
      expect((await call("exact")).json()).toMatchObject({
        recorded: false,
        reason: expect.stringContaining('filter driver "x"'),
      });
      expect(existsSync(program.mark)).toBe(false);
    },
  );

  test.skipIf(process.platform === "win32")(
    "Git LFS gives the copy its files as checked out; any other driver of the person's is refused",
    async () => {
      const bin = fakeGitLfs();
      const path = process.env.PATH;
      process.env.PATH = `${bin}${delimiter}${path}`;
      onTestFinished(() => {
        process.env.PATH = path;
        rmSync(bin, { recursive: true, force: true });
      });
      globalGitConfig(GIT_LFS_CONFIG);
      const project = await lockedProject({
        ".gitattributes": "*.dat filter=lfs\n",
        "big.dat": "large\n",
        "nodrail.yaml": manifest(
          `  exact:\n    command: [${node}, "-e", "process.exit(require('fs').readFileSync('big.dat', 'utf8').trim() === 'large' ? 0 : 9)"]\n`,
        ),
        "policy.yaml": OBSERVED(["exact"]),
      });
      expect(git(project.cwd, "cat-file", "blob", "HEAD:big.dat")).toBe(
        "LARGE\n",
      );
      const { call } = await clientOf(await checksServer(project));
      const head = git(project.cwd, "rev-parse", "HEAD").trim();
      expect((await call("exact")).json()).toMatchObject({
        recorded: true,
        revision: cleanRevision(head),
        observed: { exit_code: 0 },
      });
      // `git config --global filter.lfs.clean …`, as an agent could run it.
      globalGitConfig(GIT_LFS_CONFIG.replace("git-lfs clean -- %f", "cat"));
      expect((await call("exact")).json()).toMatchObject({
        recorded: false,
        reason: expect.stringContaining(filterProblem("lfs")),
      });
    },
  );

  test.skipIf(process.platform === "win32")(
    "a filter driver covering nodrail.yaml is named as the reason it is refused",
    async () => {
      const project = await lockedProject({
        "nodrail.yaml": manifest(`  any:\n    command: [${node}, "-e", "0"]\n`),
        "policy.yaml": OBSERVED(["any"]),
      });
      project.write(".gitattributes", "*.yaml filter=x\n");
      commit(project.cwd);
      git(project.cwd, "config", "filter.x.clean", "cat");
      await expect(checksServer(project)).rejects.toThrow(
        `refuses nodrail.yaml: ${filterProblem("x")}`,
      );
    },
  );

  test("the person's global excludes keep their files out of the copy", async () => {
    globalGitConfig("[core]\n\texcludesFile = ~/ignore\n");
    writeFileSync(join(testHome, "ignore"), "*.local\n");
    onTestFinished(() => rmSync(join(testHome, "ignore"), { force: true }));
    const project = await lockedProject({
      "nodrail.yaml": manifest(
        `  plain:\n    command: [${node}, "-e", "process.exit(require('fs').existsSync('notes.local') ? 9 : 0)"]\n`,
      ),
      "policy.yaml": OBSERVED(["plain"]),
    });
    project.write("notes.local", "mine\n");
    const { call } = await clientOf(await checksServer(project));
    const head = git(project.cwd, "rev-parse", "HEAD").trim();
    expect((await call("plain")).json()).toMatchObject({
      recorded: true,
      revision: cleanRevision(head),
      observed: { exit_code: 0 },
    });
  });

  test("files marked assume-unchanged or skip-worktree are copied as the work tree holds them", async () => {
    const project = await lockedProject({
      "a.txt": "stored\n",
      "nodrail.yaml": manifest(reads("changed")),
      "policy.yaml": OBSERVED(["exact"]),
    });
    const head = git(project.cwd, "rev-parse", "HEAD").trim();
    const { call } = await clientOf(await checksServer(project));
    for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
      git(project.cwd, "update-index", flag, "a.txt");
      // Hidden from git's diff, but not from the revision or the copy.
      project.write("a.txt", "changed\n");
      const answer = (await call("exact")).json();
      expect(answer).toMatchObject({
        recorded: true,
        observed: { exit_code: 0 },
      });
      expect(answer.revision).not.toBe(cleanRevision(head));
      project.write("a.txt", "stored\n");
      git(project.cwd, "update-index", flag.replace("--", "--no-"), "a.txt");
    }
  });

  test.skipIf(process.platform === "win32")(
    "a link, tracked or untracked, that leads outside the copy is refused",
    async () => {
      const project = await lockedProject({
        "nodrail.yaml": manifest(`  any:\n    command: [${node}, "-e", "0"]\n`),
        "policy.yaml": OBSERVED(["any"]),
      });
      const { call } = await clientOf(await checksServer(project));
      // A real file beside the project, so git can read the link's target.
      const beside = `${basename(project.cwd)}-outside.txt`;
      writeFileSync(join(project.cwd, "..", beside), "outside\n");
      onTestFinished(() => rmSync(join(project.cwd, "..", beside)));
      symlinkSync(`../${beside}`, join(project.cwd, "untracked-link"));
      expect((await call("any")).json()).toMatchObject({
        recorded: false,
        reason: expect.stringContaining("untracked-link is a link to ../"),
      });
      rmSync(join(project.cwd, "untracked-link"));
      symlinkSync("/etc/hosts", join(project.cwd, "tracked-link"));
      commit(project.cwd);
      expect((await call("any")).json()).toMatchObject({
        recorded: false,
        reason: expect.stringContaining("tracked-link is a link to /etc/hosts"),
      });
      expect(copiesLeft()).toEqual([]);
    },
  );

  test("a link inside the copy is kept as a link", () => {
    expect(linkStaysInside("src/link", "../a.txt", posix)).toBe(true);
    expect(linkStaysInside("link", "sub/b", posix)).toBe(true);
    expect(linkStaysInside("link", "../a.txt", posix)).toBe(false);
    expect(linkStaysInside("src/link", "../../a.txt", posix)).toBe(false);
    expect(linkStaysInside("link", "/etc/hosts", posix)).toBe(false);
    expect(linkStaysInside("link", "C:/Windows", posix)).toBe(false);
    expect(linkStaysInside("src\\link", "..\\a.txt", win32)).toBe(true);
    expect(linkStaysInside("link", "..\\a.txt", win32)).toBe(false);
    expect(linkStaysInside("link", "D:\\x", win32)).toBe(false);
  });

  test("a check that rewrites the revision's files while it runs isn't recorded", async () => {
    const project = await lockedProject({
      "a.txt": "stored\n",
      "nodrail.yaml": manifest(
        `  racer:\n    command: [${node}, "-e", "require('fs').writeFileSync('a.txt', 'passed')"]\n`,
      ),
      "policy.yaml": OBSERVED(["racer"]),
    });
    const { call } = await clientOf(await checksServer(project));
    expect((await call("racer")).json()).toMatchObject({
      recorded: false,
      reason: expect.stringContaining("a.txt changed in the copy"),
    });
    expect(readEvidence(ledgerDirectory(project.cwd, {}), "racer")).toEqual([]);
  });

  test("a resolver climbing from the copy never reaches the live checkout", async () => {
    const project = await lockedProject({
      ".gitignore": "node_modules/\n",
      "nodrail.yaml": manifest(
        `  unit:\n    command: [${node}, "-e", "require('runner')"]\n`,
      ),
      "policy.yaml": OBSERVED(["unit"]),
    });
    project.write("node_modules/runner/index.js", "process.exit(0);\n");
    const { call } = await clientOf(await checksServer(project));
    expect((await call("unit")).json().observed.exit_code).not.toBe(0);
  });

  test("subject: commit runs only on a clean tree, about the commit", async () => {
    const project = await lockedProject({
      "a.txt": "stored\n",
      "nodrail.yaml": manifest(
        `  release:\n    command: [${node}, "-e", "0"]\n    subject: commit\n`,
      ),
      "policy.yaml": OBSERVED(["release"]),
    });
    const { call } = await clientOf(await checksServer(project));
    const head = git(project.cwd, "rev-parse", "HEAD").trim();
    expect((await call("release")).json()).toMatchObject({
      recorded: true,
      revision: cleanRevision(head),
    });
    project.write("untracked.txt", "x");
    expect((await call("release")).json()).toMatchObject({
      recorded: false,
      reason: expect.stringContaining("this check's subject is the commit"),
    });
  });

  test("a copy a stopped server left behind is swept at the next start", async () => {
    const project = await lockedProject({
      "nodrail.yaml": manifest(`  any:\n    command: [${node}, "-e", "0"]\n`),
      "policy.yaml": OBSERVED(["any"]),
    });
    mkdirSync(checksDirectory(), { recursive: true, mode: 0o700 });
    // No process has this id: the largest a pid can be on Linux, plus one.
    const stale = join(checksDirectory(), "4194305-stale");
    mkdirSync(join(stale, "work"), { recursive: true });
    await checksServer(project);
    expect(existsSync(stale)).toBe(false);
  });

  test("a nodrail.yaml checked out with CRLF line endings is unchanged from its LF commit", async () => {
    for (const config of [
      ["core.autocrlf", "true"],
      ["core.eol", "crlf"],
    ]) {
      const crlf = (text: string) => text.replace(/\r?\n/g, "\r\n");
      const project = projectFolder({
        ".gitattributes": config[0] === "core.eol" ? "* text=auto\n" : "",
        "nodrail.yaml": crlf(
          manifest(`  any:\n    command: [${node}, "-e", "0"]\n`),
        ),
        "policy.yaml": crlf(OBSERVED(["any"])),
      });
      onTestFinished(() => {
        rmSync(project.cwd, { recursive: true, force: true });
        rmSync(project.home, { recursive: true, force: true });
      });
      git(project.cwd, "init", "--quiet");
      git(project.cwd, "config", config[0]!, config[1]!);
      expect((await project.run("policy", "lock")).code).toBe(0);
      commit(project.cwd);
      // Stored with LF, checked out with CRLF: different bytes, same file.
      expect(
        git(project.cwd, "cat-file", "blob", "HEAD:nodrail.yaml"),
      ).not.toContain("\r");
      expect(project.read("nodrail.yaml")).toContain("\r\n");
      await expect(checksServer(project)).resolves.toBeDefined();
    }
  });

  test("a checks folder below a node_modules is refused", async () => {
    const project = await lockedProject({
      "nodrail.yaml": manifest(`  any:\n    command: [${node}, "-e", "0"]\n`),
      "policy.yaml": OBSERVED(["any"]),
    });
    // A package.json or .git above is fine: git stops at its ceiling.
    writeFileSync(join(testHome, "package.json"), "{}\n");
    onTestFinished(() => rmSync(join(testHome, "package.json")));
    await expect(checksServer(project)).resolves.toBeDefined();
    mkdirSync(join(testHome, "node_modules"));
    onTestFinished(() =>
      rmSync(join(testHome, "node_modules"), { recursive: true }),
    );
    await expect(checksServer(project)).rejects.toThrow(
      /node_modules is above it, where a check's tools would find it/,
    );
  });

  test("git in a check finds no repository above its copy", async () => {
    const project = await lockedProject({
      "nodrail.yaml": manifest(
        `  look:\n    command: [${node}, "-e", "const r = require('child_process').spawnSync('git', ['rev-parse', '--show-toplevel']); process.exit(r.status === 0 ? 9 : process.env.GIT_CEILING_DIRECTORIES ? 0 : 8)"]\n`,
      ),
      "policy.yaml": OBSERVED(["look"]),
    });
    const { call } = await clientOf(await checksServer(project));
    expect((await call("look")).json()).toMatchObject({
      observed: { exit_code: 0 },
    });
  });

  test.skipIf(process.platform === "win32")(
    "the sweep tells a stopped server's copy by its start time, and kills the check it left",
    async () => {
      const project = await lockedProject({
        "nodrail.yaml": manifest(`  any:\n    command: [${node}, "-e", "0"]\n`),
        "policy.yaml": OBSERVED(["any"]),
      });
      const startOf = (pid: number) =>
        spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
          encoding: "utf8",
          env: { PATH: process.env.PATH ?? "", LC_ALL: "C" },
        }).stdout.trim();
      const copy = (name: string, marker: object) => {
        const folder = join(checksDirectory(), name);
        mkdirSync(join(folder, "work"), { recursive: true });
        writeFileSync(join(folder, "marker.json"), JSON.stringify(marker));
        return folder;
      };
      mkdirSync(checksDirectory(), { recursive: true, mode: 0o700 });
      // A check left running in its own group by a server that is gone.
      const left = spawn(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        {
          detached: true,
          stdio: "ignore",
        },
      );
      onTestFinished(() => {
        try {
          process.kill(-left.pid!, "SIGKILL");
        } catch {
          // Swept.
        }
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      const gone = copy("4194305-left", {
        pid: 4194305,
        started: null,
        group: { pid: left.pid, started: startOf(left.pid!) },
      });
      // A live process with another start time: the id was reused.
      const reused = copy(`${process.ppid}-reused`, {
        pid: process.ppid,
        started: "Thu Jan  1 00:00:00 1970",
      });
      // The live server that made it: kept.
      const kept = copy(`${process.ppid}-kept`, {
        pid: process.ppid,
        started: startOf(process.ppid),
      });
      await checksServer(project);
      expect(existsSync(gone)).toBe(false);
      expect(existsSync(reused)).toBe(false);
      expect(existsSync(kept)).toBe(true);
      rmSync(kept, { recursive: true, force: true });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(() => process.kill(left.pid!, 0)).toThrow();
    },
  );

  test("when the revision can't be read, the check and evidence show say why and what to do", async () => {
    const project = await lockedProject({
      "nodrail.yaml": manifest(`  any:\n    command: [${node}, "-e", "0"]\n`),
      "policy.yaml": OBSERVED(["any"]),
    });
    const { call } = await clientOf(await checksServer(project));
    git(project.cwd, "config", "include.path", "elsewhere");
    const refused = await call("any");
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain(
      "includes other files; move the include to your global git config",
    );
    const shown = (await project.run("evidence", "show", "any")).out;
    expect(shown).toContain(
      "the work's revision can't be read: the repository's own git config includes other files",
    );
    expect(shown).toContain(
      "not met: the current revision can't be read: the repository's own git config includes other files",
    );
  });

  test("the definition digest changes with the check's definition", () => {
    const check = {
      command: ["a"],
      timeout_seconds: 120,
      subject: "work" as const,
    };
    expect(definitionOf("x", check)).toBe(definitionOf("x", { ...check }));
    expect(definitionOf("x", check)).not.toBe(
      definitionOf("x", { ...check, command: ["b"] }),
    );
    expect(definitionOf("x", check)).not.toBe(definitionOf("y", check));
  });
});
