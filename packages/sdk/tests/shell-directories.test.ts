// A path in a shell line is read from the folder the shell is in when it
// runs, and a line can move first: `cd .. && rm nodrail.yaml` from a
// subfolder names the project's nodrail.yaml. The setup guard reads each
// word from every folder the line could be in, and refuses a line whose
// folder it can't know; in a job's session as in any other.
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { shellDirectories } from "../src/shell-directories.ts";
import { setupLift, touchedData, touchedSetup } from "../src/rules-guard.ts";

const SKILL = "agents/skills/qa/SKILL.md";

function project() {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "nodrail-folders-")),
  );
  mkdirSync(join(root, "agents/skills/qa"), { recursive: true });
  mkdirSync(join(root, "sub/deep"), { recursive: true });
  mkdirSync(join(root, "memory"));
  writeFileSync(join(root, SKILL), "x");
  writeFileSync(join(root, "nodrail.yaml"), "x");
  return root;
}

const root = project();
const guard = {
  root,
  paths: [join(root, "agents/skills/qa"), join(root, "nodrail.yaml")],
};
const sub = join(root, "sub");
const deep = join(root, "sub/deep");
const sessions = [
  ["outside a job", null],
  ["in a job's session", setupLift(root, [SKILL])],
] as const;

describe.each(sessions)("the setup guard, %s", (_name, lift) => {
  test.each([
    [sub, "cd .. && rm nodrail.yaml"],
    [sub, `cd .. && rm ${SKILL}`],
    [sub, "cd ..; rm nodrail.yaml"],
    [sub, "cd .. || true; rm nodrail.yaml"],
    [sub, "(cd .. && rm nodrail.yaml)"],
    [sub, "{ cd ..; rm nodrail.yaml; }"],
    [sub, "cd -P .. && rm nodrail.yaml"],
    [sub, "cd -- .. && rm nodrail.yaml"],
    [sub, 'cd "..";rm nodrail.yaml'],
    [sub, "cd '..' && rm nodrail.yaml"],
    [sub, `cd .. && cat ${SKILL} > /dev/null && echo x > ${SKILL}`],
    [sub, `cd .. && git add ${SKILL}`],
    [sub, "bash -c 'cd .. && rm nodrail.yaml'"],
    [deep, "cd .. && cd .. && rm nodrail.yaml"],
    [deep, "for i in 1 2; do cd ..; done; rm nodrail.yaml"],
    [deep, "f() { cd ..; }; f; f; rm nodrail.yaml"],
    [deep, "while true; do cd ..; break; done; rm nodrail.yaml"],
    [sub, `cd ${dirname(root)} && rm ${basename(root)}/nodrail.yaml`],
    [sub, "git -C .. rm nodrail.yaml"],
    [sub, "git -C .. -c x=y checkout -- nodrail.yaml"],
    [sub, "git --work-tree=.. checkout -- nodrail.yaml"],
    [sub, "git --git-dir=../.git --work-tree .. rm nodrail.yaml"],
    [sub, "env -C .. rm nodrail.yaml"],
    [sub, "env --chdir=.. rm nodrail.yaml"],
    [sub, "make -C .. -f nodrail.yaml"],
    [sub, "make --directory=.. -f nodrail.yaml"],
    [sub, "tar -C .. -xf x.tar nodrail.yaml"],
    [sub, "pnpm --dir .. exec rm nodrail.yaml"],
    [deep, 'cd "~" && rm ../../../nodrail.yaml'],
  ])("from %s, refuses %j", (cwd, command) => {
    expect(touchedSetup(command, cwd, guard, lift), command).not.toBeNull();
  });

  test.each([
    "cd $OLDPWD && rm nodrail.yaml",
    'cd "$D" && ls',
    "cd ${D} && ls",
    "cd - && ls",
    "cd ~nobody && ls",
    "cd $(git rev-parse --show-toplevel) && ls",
    "cd `pwd`/.. && ls",
    "cd \\.\\. && ls",
    "cd {..,x} && ls",
    "cd .? && ls",
    "cd '' && ls",
    "pushd .. && rm nodrail.yaml",
    "popd && rm nodrail.yaml",
    "CDPATH=.. cd x && ls",
    "HOME=.. cd && ls",
    'git -C "$D" rm nodrail.yaml',
    "env --chdir=$(pwd)/.. rm nodrail.yaml",
    "for i in a b c; do cd x; done",
  ])("refuses %j, whose folder it can't know", (command) => {
    expect(touchedSetup(command, sub, guard, lift), command).not.toBeNull();
    expect(shellDirectories(command, sub).unknown, command).not.toBeNull();
  });

  test.each([
    [sub, "cd .. && ls"],
    [sub, "cd .. && npm test"],
    [root, "cd sub && ls"],
    [root, "cd sub/deep && cd .. && ls"],
    [sub, "cd ~ && ls"],
    [sub, "cd && ls"],
    [sub, "cd /tmp && ls"],
    [sub, "git -C .. status"],
    [sub, "grep -C 3 TODO notes.txt"],
    [sub, 'git commit -m "cd into the folder"'],
  ])("from %s, lets %j through", (cwd, command) => {
    expect(touchedSetup(command, cwd, guard, lift), command).toBeNull();
  });
});

test("the folders a line can be in, each from the ones before it", () => {
  expect(shellDirectories("ls", sub)).toEqual({
    folders: [sub],
    unknown: null,
  });
  expect(shellDirectories("cd .. && cd agents", sub).folders).toEqual([
    sub,
    root,
    join(sub, "agents"),
    join(root, "agents"),
  ]);
  expect(shellDirectories("for x in a; do cd ..; done", deep).folders).toEqual(
    expect.arrayContaining([deep, sub, root, dirname(root), "/"]),
  );
  expect(shellDirectories("cd $X", sub).unknown).toBe("cd");
  expect(shellDirectories("git -C $X status", sub).unknown).toBe("-C");
  expect(shellDirectories("CDPATH=/ cd x", sub).unknown).toBe("CDPATH=");
});

test("a connection's data is read from every folder the line can be in", () => {
  const data = {
    root,
    places: [{ path: join(root, "memory"), connection: "support-memory" }],
  };
  const shell = { tool: "shell" } as never;
  expect(touchedData(shell, "cat ../memory/x", sub, data)).not.toBeNull();
  expect(touchedData(shell, "cd .. && cat memory/x", sub, data)).not.toBeNull();
  expect(touchedData(shell, "cd $X && cat memory/x", sub, data)).not.toBeNull();
  expect(touchedData(shell, "cd .. && ls", sub, data)).toBeNull();
});
