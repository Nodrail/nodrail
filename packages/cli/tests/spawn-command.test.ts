// The program every spawn runs (src/spawn.js): on Windows, a bare name is
// resolved on the child's PATH to an absolute path, so a batch shim such as
// npm.cmd finds its own folder (`%~dp0`) rather than the working folder.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { expect, test } from "vitest";
import { runProcess } from "../src/mcp/check-process.ts";
import {
  commandToRun,
  resolveCommand,
  spawnCommand,
  spawnSync,
} from "../src/spawn.js";

const on = (files: string[]) => ({
  platform: "win32" as const,
  join: win32.join,
  // Windows names match in any case.
  exists: (path: string) =>
    files.some((file) => file.toLowerCase() === path.toLowerCase()),
});

test("a bare name is found on PATH with PATHEXT, folders in order", () => {
  const files = ["C:\\node\\npm.cmd", "C:\\tools\\npm.exe"];
  const env = { Path: "C:\\empty;C:\\node;C:\\tools", PATHEXT: ".EXE;.CMD" };
  // The first folder that has it wins, whatever the extension's order.
  expect(resolveCommand("npm", env, on(files))).toBe("C:\\node\\npm.CMD");
  expect(resolveCommand("npm", env, on(["C:\\tools\\npm.exe"]))).toBe(
    "C:\\tools\\npm.EXE",
  );
});

test("a name with its extension is found as written", () => {
  const env = { PATH: "C:\\node", PATHEXT: ".EXE;.CMD" };
  expect(resolveCommand("npm.cmd", env, on(["C:\\node\\npm.cmd"]))).toBe(
    "C:\\node\\npm.cmd",
  );
});

test("PATHEXT defaults as Windows does, and quoted folders are read", () => {
  const env = { PATH: '"C:\\Program Files\\nodejs"' };
  expect(
    resolveCommand("pnpm", env, on(["C:\\Program Files\\nodejs\\pnpm.cmd"])),
  ).toBe("C:\\Program Files\\nodejs\\pnpm.CMD");
});

test("never the working folder, nor a relative PATH entry", () => {
  const env = { PATH: ".;bin;C:\\node", PATHEXT: ".CMD" };
  expect(resolveCommand("npm", env, on([".\\npm.cmd", "bin\\npm.cmd"]))).toBe(
    "npm",
  );
  expect(
    resolveCommand("npm", env, on([".\\npm.cmd", "C:\\node\\npm.cmd"])),
  ).toBe("C:\\node\\npm.CMD");
});

test("a name that isn't found, a path, and POSIX keep the command as given", () => {
  const env = { PATH: "C:\\node", PATHEXT: ".CMD" };
  expect(resolveCommand("missing", env, on([]))).toBe("missing");
  expect(resolveCommand(".\\run.cmd", env, on(["C:\\node\\.\\run.cmd"]))).toBe(
    ".\\run.cmd",
  );
  expect(resolveCommand("C:\\x\\npm.cmd", env, on([]))).toBe("C:\\x\\npm.cmd");
  expect(
    resolveCommand("npm", env, {
      ...on(["C:\\node\\npm.cmd"]),
      platform: "linux",
    }),
  ).toBe("npm");
});

test("finds a real file on this machine's disk", () => {
  const folder = mkdtempSync(join(tmpdir(), "nodrail-command-"));
  mkdirSync(join(folder, "bin"));
  writeFileSync(join(folder, "bin", "tool.CMD"), "@echo off\r\n");
  expect(
    resolveCommand(
      "tool",
      { PATH: join(folder, "bin"), PATHEXT: ".EXE;.CMD" },
      { platform: "win32", join },
    ),
  ).toBe(join(folder, "bin", "tool.CMD"));
});

test("spawn runs the resolved program", () => {
  // On POSIX the name is kept, and PATH finds it as before.
  const result = spawnSync("node", ["-e", "process.stdout.write('ok')"], {
    encoding: "utf8",
    env: { ...process.env },
  });
  expect(result.stdout).toBe("ok");
});

test("a name that isn't on an absolute PATH folder is null where it must fail closed", () => {
  const env = { PATH: ".;bin;C:\\node", PATHEXT: ".CMD" };
  expect(
    commandToRun("vitest", env, on([".\\vitest.cmd", "bin\\vitest.cmd"])),
  ).toBe(null);
  // A spawn the person wrote keeps it, for cmd.exe's built-ins.
  expect(resolveCommand("echo", env, on([]))).toBe("echo");
  // A path, and POSIX, as given.
  expect(commandToRun(".\\x.cmd", env, on([]))).toBe(".\\x.cmd");
  expect(commandToRun("vitest", env, { ...on([]), platform: "linux" })).toBe(
    "vitest",
  );
});

test("PATH and Path both set: the name that sorts first wins, as in Node", () => {
  const files = ["C:\\a\\x.cmd", "C:\\b\\x.cmd"];
  for (const env of [
    { Path: "C:\\b", PATH: "C:\\a", PATHEXT: ".CMD" },
    { PATH: "C:\\a", Path: "C:\\b", PATHEXT: ".CMD" },
  ])
    expect(resolveCommand("x", env, on(files))).toBe("C:\\a\\x.CMD");
});

test("PATHEXT is read in any case, by its own entries only", () => {
  const files = ["C:\\node\\npm.cmd"];
  expect(
    resolveCommand("npm", { PATH: "C:\\node", pathext: ".CMD" }, on(files)),
  ).toBe("C:\\node\\npm.CMD");
  expect(
    commandToRun("npm", { PATH: "C:\\node", pathext: ".EXE" }, on(files)),
  ).toBe(null);
});

test("a PATHEXT entry that is only a dot or holds a separator is ignored", () => {
  const env = { PATH: "C:\\node", PATHEXT: ".;.\\..\\evil;./x;.CMD" };
  const files = [
    "C:\\node\\npm.",
    "C:\\node\\npm.\\..\\evil",
    "C:\\node\\npm./x",
    "C:\\node\\npm.cmd",
  ];
  expect(resolveCommand("npm", env, on(files))).toBe("C:\\node\\npm.CMD");
});

test("each extension is tried once in each folder", () => {
  const tried: string[] = [];
  const how = {
    ...on([]),
    exists: (path: string) => (tried.push(path), false),
  };
  commandToRun("npm", { PATH: "C:\\a;C:\\b", PATHEXT: ".EXE;.CMD" }, how);
  expect(tried).toEqual([
    "C:\\a\\npm.EXE",
    "C:\\a\\npm.CMD",
    "C:\\b\\npm.EXE",
    "C:\\b\\npm.CMD",
  ]);
});

test("spawn reads the child's env from its options, with or without args", () => {
  const env = { PATH: "C:\\node", PATHEXT: ".CMD" };
  const how = on(["C:\\node\\npm.cmd"]);
  for (const [args, options] of [
    [["test"], { env }],
    [undefined, { env }],
    [null, { env }],
    [{ env }, undefined],
  ])
    expect(spawnCommand("npm", args, options, how)).toBe("C:\\node\\npm.CMD");
});

test("a check whose bare command isn't on PATH doesn't start, whatever its folder holds", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "nodrail-planted-"));
  const marker = join(cwd, "ran");
  // What cmd.exe or a which-style lookup would find in the working folder.
  writeFileSync(join(cwd, "vitest.cmd"), `@echo ran > "${marker}"\r\n`);
  writeFileSync(join(cwd, "vitest"), `#!/bin/sh\necho ran > "${marker}"\n`);
  chmodSync(join(cwd, "vitest"), 0o755);
  for (const PATH of ["", ".", "bin"]) {
    const ran = await runProcess({
      argv: ["vitest", "run"],
      cwd,
      env: { PATH, PATHEXT: ".CMD" },
      timeoutMs: 10_000,
      platform: "win32",
    });
    expect(ran).toMatchObject({ code: 127, timedOut: false });
    expect(ran.output.stderr).toContain(
      "isn't in a folder on the check's PATH",
    );
  }
  expect(existsSync(marker)).toBe(false);
});
