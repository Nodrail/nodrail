// The program every spawn runs (src/spawn.js): on Windows, a bare name is
// resolved on the child's PATH to an absolute path, so a batch shim such as
// npm.cmd finds its own folder (`%~dp0`) rather than the working folder.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { expect, test } from "vitest";
import { resolveCommand, spawnSync } from "../src/spawn.js";

const on = (files: string[]) => ({
  platform: "win32" as const,
  join: win32.join,
  exists: (path: string) => files.includes(path),
});

test("a bare name is found on PATH with PATHEXT, folders in order", () => {
  const files = ["C:\\node\\npm.cmd", "C:\\tools\\npm.exe"];
  const env = { Path: "C:\\empty;C:\\node;C:\\tools", PATHEXT: ".EXE;.CMD" };
  // The first folder that has it wins, whatever the extension's order.
  expect(resolveCommand("npm", env, on(files))).toBe("C:\\node\\npm.cmd");
  expect(resolveCommand("npm", env, on(["C:\\tools\\npm.exe"]))).toBe(
    "C:\\tools\\npm.exe",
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
  ).toBe("C:\\Program Files\\nodejs\\pnpm.cmd");
});

test("never the working folder, nor a relative PATH entry", () => {
  const env = { PATH: ".;bin;C:\\node", PATHEXT: ".CMD" };
  expect(resolveCommand("npm", env, on([".\\npm.cmd", "bin\\npm.cmd"]))).toBe(
    "npm",
  );
  expect(
    resolveCommand("npm", env, on([".\\npm.cmd", "C:\\node\\npm.cmd"])),
  ).toBe("C:\\node\\npm.cmd");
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
  writeFileSync(join(folder, "bin", "tool.cmd"), "@echo off\r\n");
  expect(
    resolveCommand(
      "tool",
      { PATH: join(folder, "bin"), PATHEXT: ".EXE;.CMD" },
      { platform: "win32", join },
    ),
  ).toBe(join(folder, "bin", "tool.cmd"));
});

test("spawn runs the resolved program", () => {
  // On POSIX the name is kept, and PATH finds it as before.
  const result = spawnSync("node", ["-e", "process.stdout.write('ok')"], {
    encoding: "utf8",
    env: { ...process.env },
  });
  expect(result.stdout).toBe("ok");
});
