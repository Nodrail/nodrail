import {
  closeSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { describe, expect, test } from "vitest";
import {
  journalWriter,
  replayJournal,
  stageJournal,
} from "../src/project/journal.ts";
import { linkText } from "../src/import/sources.ts";
import { fromProject } from "../src/setup/adopted.ts";

/** Whether this machine lets a test make links (Windows may not). */
const canLink = (() => {
  const folder = mkdtempSync(join(tmpdir(), "nodrail-link-"));
  try {
    writeFileSync(join(folder, "to"), "");
    symlinkSync("to", join(folder, "from"));
    return true;
  } catch {
    return false;
  }
})();

/** A file's inode and text, read through one handle. */
function opened(path: string) {
  const handle = openSync(path, "r");
  try {
    return { ino: fstatSync(handle).ino, text: readFileSync(handle, "utf8") };
  } finally {
    closeSync(handle);
  }
}

/** A project whose a.md links to a file in a folder beside it. */
function linked(text: string) {
  const root = mkdtempSync(join(tmpdir(), "nodrail-project-"));
  const shared = mkdtempSync(join(tmpdir(), "nodrail-shared-"));
  const file = join(shared, "a.md");
  writeFileSync(file, text);
  symlinkSync(relative(root, file), join(root, "a.md"));
  const through = fromProject(root, realpathSync(file));
  /** A journal writing `bytes` through the link, staged and ready. */
  const staged = (bytes: string) => {
    const folder = mkdtempSync(join(tmpdir(), "nodrail-journal-"));
    const writer = journalWriter(root);
    writer.changeThrough("a.md", through, Buffer.from(bytes));
    stageJournal(folder, writer.entries, writer.contents);
    return folder;
  };
  return { root, shared, file, staged };
}

describe.skipIf(!canLink)("a journal that writes through a link", () => {
  test("writes the file in place, keeps the link, and leaves nothing beside it", () => {
    const { root, shared, file, staged } = linked("before\n");
    const { ino } = opened(file);
    const folder = staged("after\n");
    expect(replayJournal(root, folder)).toEqual([]);
    // In place: the same file, never one renamed over it.
    expect(opened(file)).toEqual({ ino, text: "after\n" });
    expect(linkText(join(root, "a.md"))).toBe(
      relative(root, file).split(sep).join("/"),
    );
    expect(readdirSync(shared)).toEqual(["a.md"]);
    // Replayed again, it is already done.
    expect(replayJournal(root, folder)).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe("after\n");
  });

  test("a write that stopped partway is finished by the next replay", () => {
    const { root, file, staged } = linked("before\n");
    const folder = staged("after, in full\n");
    // As if nodrail stopped after it began writing: half the bytes there.
    writeFileSync(join(folder, "setup", "0.begun"), "");
    writeFileSync(file, "after, in");
    expect(replayJournal(root, folder)).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe("after, in full\n");
  });

  test("a file someone changed meanwhile, or a link that now leads elsewhere, is left alone", () => {
    const { root, file, staged } = linked("before\n");
    const folder = staged("after\n");
    writeFileSync(file, "theirs\n");
    expect(replayJournal(root, folder)).toEqual(["a.md"]);
    expect(readFileSync(file, "utf8")).toBe("theirs\n");
    const moved = linked("before\n");
    const again = moved.staged("after\n");
    const other = join(moved.shared, "other.md");
    writeFileSync(other, "before\n");
    const link = join(moved.root, "a.md");
    // The same link name, now leading to another file.
    rmSync(link);
    symlinkSync(relative(moved.root, other), link);
    expect(replayJournal(moved.root, again)).toEqual(["a.md"]);
    expect(readFileSync(other, "utf8")).toBe("before\n");
    expect(readFileSync(moved.file, "utf8")).toBe("before\n");
  });
});
