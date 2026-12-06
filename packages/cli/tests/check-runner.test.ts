// The check runner (`nodrail mcp --allow-checks`): it runs only what the
// locked nodrail.yaml declares, in a clean copy of the observed revision,
// kills a check's whole process tree, and records a generic observation the
// team's contract maps; only its own events count for a check's evidence.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, onTestFinished, test } from "vitest";
import {
  ledgerDirectory,
  readEvidence,
  recordEvidence,
} from "@nodrail/sdk/ledger";
import { insideTree } from "../src/mcp/check-copy.ts";
import { OUTPUT_TAIL_BYTES, treeKill } from "../src/mcp/check-process.ts";
import { serverFor } from "../src/mcp/main.ts";
import { projectFolder } from "./support/project-folder.ts";

const node = JSON.stringify(process.execPath);

/** A policy whose contract and gate read the observation itself. */
const OBSERVED = (names: string[], extra = "") => `- required_engine_version: 6
- contracts:
    shapes:
      check-run:
        properties:
          exit_code: { type: integer }
          isolation: { values: [worktree, worktree-setup], optional: true }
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
    // An edited command, never locked.
    project.write(
      "nodrail.yaml",
      project.read("nodrail.yaml").replace("exit(1)", "exit(0)"),
    );
    await expect(checksServer(project)).rejects.toThrow(
      "nodrail.yaml changed since it was locked",
    );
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
    expect(answer.observed).toMatchObject({ isolation: "worktree" });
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
    // The copy is gone, and so is git's record of it.
    const worktrees = execFileSync("git", ["worktree", "list"], {
      cwd: project.cwd,
      encoding: "utf8",
    });
    expect(worktrees.trim().split("\n")).toHaveLength(1);
  });

  test("a declared setup runs in the copy first, and is recorded as the isolation", async () => {
    const make = `const fs = require('fs'); fs.mkdirSync('node_modules/runner', { recursive: true }); fs.writeFileSync('node_modules/runner/run.mjs', 'process.exit(0);')`;
    const project = await lockedProject({
      ".gitignore": "node_modules/\n",
      "nodrail.yaml": manifest(
        [
          `  unit:`,
          `    command: [${node}, node_modules/runner/run.mjs]`,
          `    setup: { command: [${node}, "-e", ${JSON.stringify(make)}] }`,
          `  dirty:`,
          `    command: [${node}, "-e", "process.exit(0)"]`,
          `    setup: { command: [${node}, "-e", "require('fs').writeFileSync('stray.txt', 'x')"] }`,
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
      observed: { exit_code: 0, isolation: "worktree-setup" },
      validation: { state: "valid" },
    });
    // The live checkout never got what setup made.
    expect(existsSync(join(project.cwd, "node_modules"))).toBe(false);
    // A setup that changes the work makes the check about something else.
    expect((await call("dirty")).json()).toMatchObject({
      recorded: false,
      reason: expect.stringContaining("Make setup write only ignored files"),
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
      const grandchild = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => require('fs').writeFileSync(${JSON.stringify(late)}, 'alive'), 2500)`;
      const parent = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'ignore' }); setInterval(() => {}, 1000)`;
      const project = await lockedProject({
        "nodrail.yaml": manifest(
          `  hang:\n    command: [${node}, "-e", ${JSON.stringify(parent)}]\n    timeout_seconds: 1\n`,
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
      observed: { exit_code: 0, isolation: "worktree" },
      value: { exit_code: 0, isolation: "worktree" },
    });
    expect(Object.keys(ok!.value!).sort()).toEqual(["exit_code", "isolation"]);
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
