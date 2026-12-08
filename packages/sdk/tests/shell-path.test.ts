// On Windows the agent's shell is Git Bash: `\` is an escape there, so an
// agent writes `C:/x`, a quoted `'C:\x'`, or Git Bash's own `/c/x`, and a
// path from `/` that names no drive is in Git's mounts. These read lines
// as Windows would, through `path.win32`, on every platform.
import { posix, win32 } from "node:path";
import { describe, expect, test } from "vitest";
import { shellDirectories } from "../src/shell-directories.ts";
import { shellPath } from "../src/shell-path.ts";
import { unknownFolderWord } from "../src/unknown-folder.ts";

const proj = "C:\\Users\\me\\proj";
const sub = `${proj}\\sub`;

test("where a word leads from a folder, as Git Bash reads it", () => {
  expect(shellPath("C:/Users/me", sub, win32)).toBe("C:\\Users\\me");
  expect(shellPath("C:\\Users\\me", sub, win32)).toBe("C:\\Users\\me");
  expect(shellPath("/c/Users/me", sub, win32)).toBe("C:\\Users\\me");
  expect(shellPath("/D", sub, win32)).toBe("D:\\");
  expect(shellPath("..", sub, win32)).toBe(proj);
  expect(shellPath("../..\\x", sub, win32)).toBe("C:\\Users\\me\\x");
  expect(shellPath("//server/share", sub, win32)).toBe("\\\\server\\share\\");
  for (const mounted of ["/", "/tmp", "/cd/x", "\\x"])
    expect(shellPath(mounted, sub, win32), mounted).toBeNull();
  expect(shellPath("/tmp", "/home/me", posix)).toBe("/tmp");
});

describe("the folders a Windows line can be in", () => {
  const home = "C:\\Users\\me";
  const folders = (line: string) =>
    shellDirectories(line, sub, { flavor: win32, home });

  test.each([
    "cd C:/Users/me && ls",
    "cd 'C:\\Users\\me' && ls",
    'cd "C:\\Users\\me" && ls',
    "cd /c/Users/me && ls",
    "cd ../.. && ls",
    "git -C C:/Users/me status",
  ])("%s is in C:\\Users\\me", (line) => {
    expect(folders(line)).toEqual({
      folders: [sub, "C:\\Users\\me"],
      unknown: null,
    });
  });

  test("unquoted, `\\` is an escape: bash hands cd C:Usersme, a folder on drive C from where it is", () => {
    expect(folders("cd C:\\Users\\me && ls").folders).toEqual([
      sub,
      `${sub}\\Usersme`,
    ]);
  });

  test.each([
    ["cd $HOME/x && ls", `${home}\\x`],
    ['cd "$HOME"/x && ls', `${home}\\x`],
    ["cd ${HOME}/x && ls", `${home}\\x`],
    ["cd ~/x && ls", `${home}\\x`],
    ["cd && ls", home],
    ["cd $PWD/.. && ls", proj],
    ['cd "$PWD"/.. && ls', proj],
  ])(
    "%s takes the folder as a value: a Windows home's \\ is no escape",
    (line, folder) => {
      expect(folders(line)).toEqual({ folders: [sub, folder], unknown: null });
    },
  );

  test("$HOMEDIR is another variable, not $HOME", () => {
    expect(folders("cd $HOMEDIR && ls").unknown?.move).toBe("cd");
  });

  test("a path from / that names no drive is somewhere Git's mounts decide", () => {
    expect(folders("cd /tmp && rm proj/nodrail.yaml").unknown).toEqual({
      move: "cd",
      words: ["proj/nodrail.yaml"],
      pieces: ["/tmp"],
    });
  });
});

test("from a folder it can't know, a word reaches the setup by drive, mount or any case", () => {
  const place = {
    root: proj,
    paths: [`${proj}\\nodrail.yaml`, `${proj}\\agents\\skills\\qa`],
  };
  const word = (words: string[]) =>
    unknownFolderWord({ move: "cd", words, pieces: [] }, place, win32);
  for (const risky of [
    "C:/",
    "c:/users",
    "/c",
    "/c/",
    "'C:\\'",
    "skills",
    "NODRAIL.YAML",
    "'x\\..\\..'",
  ])
    expect(word([risky]), risky).not.toBeNull();
  for (const safe of ["D:/", "C:/Windows", "/tmp", "/c/Windows/Temp", "src"])
    expect(word([safe]), safe).toBeNull();
});
