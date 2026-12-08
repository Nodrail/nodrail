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

  // From a folder the hook can't know, a word is judged by what it could
  // reach from anywhere: a protected name, `.` or `..`, an expansion, or
  // a path into the project.
  test.each([
    [
      'cd "$(git rev-parse --show-toplevel)" && rm nodrail.yaml',
      "nodrail.yaml",
    ],
    ['cd "$(git rev-parse --show-toplevel)" && cat SKILL.md', "SKILL.md"],
    ['cd "$(git rev-parse --show-toplevel)" && rm -rf .', "."],
    ['cd "$(git rev-parse --show-toplevel)" && rm -rf ..', ".."],
    ['cd "$(git rev-parse --show-toplevel)" && rm -rf x/..', "x/.."],
    ['cd "$(git rev-parse --show-toplevel)" && rm -rf agents', "agents"],
    ['cd "$(git rev-parse --show-toplevel)" && rm *', "*"],
    ['cd "$D" && rm -rf "$X"', '"$X"'],
    ["cd $OLDPWD && rm NODRAIL.YAML", "NODRAIL.YAML"],
    ["cd - && echo x > SKILL.md", "SKILL.md"],
    ["cd ~nobody && rm -rf skills", "skills"],
    ['cd "$D/agents" && ls', '"$D/agents"'],
    ["cd `pwd`/.. && rm -r qa", "qa"],
    ["pushd .. && rm nodrail.yaml", "nodrail.yaml"],
    ["popd && rm -rf agents/skills", "agents/skills"],
    ["CDPATH=.. cd x && rm nodrail.yaml", "nodrail.yaml"],
    ['git -C "$D" rm nodrail.yaml', "nodrail.yaml"],
    ["git --work-tree=$D checkout -- .", "."],
    ["env --chdir=$(pwd)/.. rm nodrail.yaml", "nodrail.yaml"],
    [`cd "$D" && cp x ${join(root, "notes.txt")}`, join(root, "notes.txt")],
    ["for i in a b c d e f; do cd x; done; rm -rf .", "."],
    ['cd "$D" && > nodrail.yaml', "nodrail.yaml"],
    ['cd "$D" && echo x >SKILL.md', "SKILL.md"],
    ['cd "$D" && ./agents/run.sh', "./agents/run.sh"],
  ])("refuses %j, which could reach the setup from there", (command, word) => {
    expect(touchedSetup(command, sub, guard, lift), command).toBe(word);
    expect(shellDirectories(command, sub).unknown, command).not.toBeNull();
  });

  test.each([
    'cd "$(git rev-parse --show-toplevel)" && pnpm test',
    "cd $(git rev-parse --show-toplevel) && pnpm lint --fix",
    "cd $HOME/x && ls",
    'pushd "$D" && make',
    "popd && ls",
    'git -C "$D" status',
    "git --work-tree=$D status",
    "cd - && git log --oneline -3",
    'cd "$D" && npm run build -- --out=dist',
    "cd `pwd` && ls src",
    "for i in a b c d e f; do cd x; done; ls",
    'cd "$D" && git status && git diff HEAD~1 -- src',
    'cd "$D" && FOO=1 pnpm test',
  ])("lets %j through: nothing in it could reach the setup", (command) => {
    expect(touchedSetup(command, sub, guard, lift), command).toBeNull();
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
  expect(shellDirectories("ls && cd $X && pnpm test", sub).unknown).toEqual({
    move: "cd",
    from: "cd $X && pnpm test",
  });
  expect(shellDirectories("git -C $X status", sub).unknown).toEqual({
    move: "-C",
    from: "-C $X status",
  });
  expect(shellDirectories("CDPATH=/ cd x", sub).unknown?.move).toBe("cd");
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
  writeFileSync(join(root, "memory/support.jsonl"), "{}");
  expect(
    touchedData(shell, "cd $X && cat support.jsonl", sub, data),
  ).not.toBeNull();
  expect(touchedData(shell, "cd $X && pnpm test", sub, data)).toBeNull();
  expect(touchedData(shell, "cd .. && ls", sub, data)).toBeNull();
});
