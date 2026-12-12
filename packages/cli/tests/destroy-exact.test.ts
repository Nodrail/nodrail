// `nodrail destroy` puts a settings file `apply` changed back byte for byte,
// and only while nobody has edited it since: an edit is never written over.
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { filesUnder, locked, RESOURCES } from "./support/setup-project.ts";

const SETTINGS = ".claude/settings.json";
const ORIGINALS = ".nodrail/originals";

/** The team, with a connection so `.mcp.json` is written too. */
const CONNECTED = {
  ...RESOURCES,
  "nodrail.yaml": `${RESOURCES["nodrail.yaml"]}connections:
  notes:
    command: ${JSON.stringify(process.execPath)}
    args: [./notes.cjs]
    operations: { list: {} }
`,
  "notes.cjs": `const { createInterface } = require("node:readline");
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "notes", version: "1" } } });
  else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "list", inputSchema: { type: "object", properties: {} } }] } });
});
`,
};

const WRITTEN: [string, string][] = [
  ["four spaces", '{\n    "theme": "dark",\n    "model": "opus"\n}\n'],
  ["tabs", '{\n\t"theme": "dark"\n}\n'],
  ["one line, no trailing newline", '{"theme":"dark","model":"opus"}'],
  ["several trailing newlines", '{ "theme": "dark" }\n\n\n'],
  ["CRLF", '{\r\n  "theme": "dark",\r\n  "model": "opus"\r\n}\r\n'],
  [
    "key order around nodrail's own",
    '{\n  "zeta": 1,\n  "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "say done" }] }] },\n  "alpha": [1,2]\n}\n',
  ],
  ["escapes and numbers", '{ "note": "caf\\u00e9", "n": 1.0, "big": 1e3 }\n'],
  ["an empty object", "{}\n"],
  ["empty entries of its own", '{ "hooks": {}, "enabledPlugins": {} }\n'],
];

const ok = (result: { code: number; out: string; err: string }) =>
  expect(result.code, result.out + result.err).toBe(0);

describe("destroy puts back what apply changed", () => {
  test.each(WRITTEN)("settings.json with %s", async (_name, text) => {
    const p = await locked({ ...RESOURCES, [SETTINGS]: text });
    const before = filesUnder(p.cwd);
    ok(await p.run("apply", "--yes"));
    expect(p.read(SETTINGS)).not.toBe(text);
    const gone = await p.run("destroy", "--yes");
    ok(gone);
    expect(gone.out).toMatch(
      /~ \.claude\/settings\.json\s+.*your file from before apply put back as it was/,
    );
    expect(p.read(SETTINGS)).toBe(text);
    expect(filesUnder(p.cwd)).toEqual(before);
    expect(existsSync(join(p.cwd, ".nodrail"))).toBe(false);
  });

  test(".mcp.json too, and after several applies it is still the first file", async () => {
    const mcp =
      '{\r\n\t"mcpServers": { "gh": {"command":"gh-mcp"} },\r\n\t"x": 1 }';
    const settings = '{"model":"opus"}';
    const p = await locked({
      ...CONNECTED,
      ".mcp.json": mcp,
      [SETTINGS]: settings,
    });
    ok(await p.run("apply", "--yes"));
    // A second setup writes both again: the first files are still kept.
    p.write(
      "nodrail.yaml",
      p.read("nodrail.yaml").replace("  notes:", "  memo:"),
    );
    p.write(
      "resources/team.yaml",
      p.read("resources/team.yaml").replace("  entry: lead\n", ""),
    );
    ok(await p.run("policy", "lock"));
    ok(await p.run("apply", "--yes"));
    expect(p.read(".mcp.json")).toContain("memo");
    ok(await p.run("destroy", "--yes"));
    expect(p.read(".mcp.json")).toBe(mcp);
    expect(p.read(SETTINGS)).toBe(settings);
  });

  test("with its connections gone before destroy, .mcp.json still goes back", async () => {
    const mcp = '{"mcpServers":{"gh":{"command":"gh-mcp"}}}';
    const p = await locked({ ...CONNECTED, ".mcp.json": mcp });
    ok(await p.run("apply", "--yes"));
    p.write("nodrail.yaml", RESOURCES["nodrail.yaml"]);
    ok(await p.run("policy", "lock"));
    ok(await p.run("apply", "--yes"));
    ok(await p.run("destroy", "--yes"));
    expect(p.read(".mcp.json")).toBe(mcp);
  });
});

describe("destroy never writes over an edit made after apply", () => {
  const start = '{"theme":"dark","model":"opus"}';
  const applied = async () => {
    const p = await locked({ ...RESOURCES, [SETTINGS]: start });
    ok(await p.run("apply", "--yes"));
    return p;
  };

  test("an added key stays, with only nodrail's entries out", async () => {
    const p = await applied();
    const now = JSON.parse(p.read(SETTINGS)) as Record<string, unknown>;
    p.write(SETTINGS, JSON.stringify({ ...now, mine: true, model: "sonnet" }));
    const { out, code } = await p.run("destroy", "--yes");
    expect(code).toBe(0);
    expect(out).not.toContain("your file from before apply");
    expect(JSON.parse(p.read(SETTINGS))).toEqual({
      theme: "dark",
      model: "sonnet",
      mine: true,
    });
    expect(existsSync(join(p.cwd, ORIGINALS))).toBe(false);
  });

  test("keys only put in another order keep that order", async () => {
    const p = await applied();
    const { theme, ...rest } = JSON.parse(p.read(SETTINGS)) as Record<
      string,
      unknown
    >;
    p.write(SETTINGS, JSON.stringify({ ...rest, theme }));
    ok(await p.run("destroy", "--yes"));
    expect(Object.keys(JSON.parse(p.read(SETTINGS)))).toEqual([
      "model",
      "theme",
    ]);
  });

  test("an edit before a second apply stays: the first file is no longer theirs", async () => {
    const p = await applied();
    const now = JSON.parse(p.read(SETTINGS)) as Record<string, unknown>;
    p.write(SETTINGS, JSON.stringify({ ...now, mine: true }));
    p.write(
      "resources/team.yaml",
      p.read("resources/team.yaml").replace("  entry: lead\n", ""),
    );
    ok(await p.run("policy", "lock"));
    ok(await p.run("apply", "--yes"));
    ok(await p.run("destroy", "--yes"));
    expect(JSON.parse(p.read(SETTINGS))).toEqual({
      theme: "dark",
      model: "opus",
      mine: true,
    });
  });

  test("a file they removed stays removed", async () => {
    const p = await applied();
    rmSync(join(p.cwd, SETTINGS));
    ok(await p.run("destroy", "--yes"));
    expect(existsSync(join(p.cwd, SETTINGS))).toBe(false);
  });
});

describe("what apply keeps to put back", () => {
  test("is never offered to git, and never holds nodrail's own entries", async () => {
    const p = await locked({ ...RESOURCES, [SETTINGS]: '{"theme":"dark"}' });
    ok(await p.run("apply", "--yes"));
    expect(p.read(`${ORIGINALS}/.gitignore`)).toBe("*\n");
    const committed = p.read(SETTINGS);
    // A clone that has the applied settings but not nodrail's state.
    const clone = await locked({ ...RESOURCES, [SETTINGS]: committed });
    ok(await clone.run("apply", "--yes"));
    ok(await clone.run("destroy", "--yes"));
    expect(clone.read(SETTINGS)).not.toContain("nodrail");
  });

  test("a copy changed since is not put back: nodrail's entries come out instead", async () => {
    const p = await locked({ ...RESOURCES, [SETTINGS]: '{"theme":"dark"}' });
    ok(await p.run("apply", "--yes"));
    p.write(`${ORIGINALS}/${SETTINGS}`, '{"permissions":{"allow":["Bash"]}}');
    ok(await p.run("destroy", "--yes"));
    expect(JSON.parse(p.read(SETTINGS))).toEqual({ theme: "dark" });
  });

  test("a settings file nodrail made alone is still removed", async () => {
    const p = await locked();
    ok(await p.run("apply", "--yes"));
    expect(existsSync(join(p.cwd, ORIGINALS))).toBe(false);
    ok(await p.run("destroy", "--yes"));
    expect(existsSync(join(p.cwd, ".claude"))).toBe(false);
  });
});
