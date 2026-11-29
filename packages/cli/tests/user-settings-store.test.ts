import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { readUserSettings } from "../src/setup/user-settings-store.ts";

const folder = () => mkdtempSync(join(tmpdir(), "nodrail-user-settings-"));

describe("reading Claude Code's user settings", () => {
  test("a missing file is empty settings, and an object is read as written", () => {
    const at = folder();
    const path = join(at, "settings.json");
    expect(readUserSettings(path)).toEqual({ text: null, current: {} });
    writeFileSync(path, '{ "env": { "A": "1" } }\n');
    expect(readUserSettings(path)).toEqual({
      text: '{ "env": { "A": "1" } }\n',
      current: { env: { A: "1" } },
    });
  });

  test("a folder, an array or broken JSON is refused", () => {
    const at = folder();
    const dir = join(at, "dir.json");
    mkdirSync(dir);
    expect(readUserSettings(dir)).toEqual({
      refusal: "it isn't a JSON object",
    });
    const list = join(at, "list.json");
    writeFileSync(list, "[]");
    expect(readUserSettings(list)).toEqual({
      refusal: "it isn't a JSON object",
    });
    const broken = join(at, "broken.json");
    writeFileSync(broken, "{");
    expect(readUserSettings(broken)).toEqual({
      refusal: "it isn't a JSON object",
    });
  });

  test.skipIf(process.platform === "win32")(
    "a link is refused without reading where it points",
    () => {
      const at = folder();
      const target = join(at, "elsewhere.json");
      writeFileSync(target, "{}");
      const path = join(at, "settings.json");
      symlinkSync(target, path);
      expect(readUserSettings(path)).toEqual({
        refusal: "the file is a link, which writing would replace",
      });
    },
  );
});
