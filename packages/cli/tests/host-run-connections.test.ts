// Connections the host runs and signs in to itself (`sign_in: host`): the
// host's own file holds the URL, the person signs in with the host's own
// command, and the hook judges each call as for any other connection.
import { parse as parseToml } from "smol-toml";
import { parse } from "yaml";
import { describe, expect, test } from "vitest";
import { healthCheck, startChecks } from "../src/setup/connections.ts";
import { claudeManagedChecks } from "../src/setup/managed.ts";
import { readConnection } from "../src/commands/connection.ts";
import {
  codexTools,
  copilotTools,
  locked,
  project,
  RESOURCES,
} from "./support/setup-project.ts";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SECRET = "marker-host-run-51d0-not-for-files";
const DOCS = `connections:
  docs:
    url: https://mcp.example.com/mcp
    sign_in: host
    headers:
      X-Team: release
      X-Route: { fromEnv: DOCS_ROUTE }
    operations:
      search: {}
`;
const files = (runtime = "claude-code", docs = DOCS) => ({
  ...RESOURCES,
  "nodrail.yaml": `${RESOURCES["nodrail.yaml"].replace("runtime: claude-code", `runtime: ${runtime}`)}${docs}`,
});

describe("what apply writes", () => {
  test("Claude Code gets its own remote entry, the secret by variable", async () => {
    const p = await locked(files());
    p.env.DOCS_ROUTE = SECRET;
    const plan = p.plan();
    const entry = (plan.merged[".mcp.json"] as any).mcpServers.docs;
    expect(entry).toEqual({
      type: "http",
      url: "https://mcp.example.com/mcp",
      headers: { "X-Team": "release", "X-Route": "${DOCS_ROUTE}" },
    });
    expect(JSON.stringify([plan.merged, plan.files])).not.toContain(SECRET);
  });

  test("Codex gets its own remote table, the secret by variable", async () => {
    const p = await locked(files("codex"), codexTools());
    const config = p
      .plan()
      .files.find((each) => each.path === ".codex/config.toml")!;
    expect(
      (parseToml(config.content.toString()) as any).mcp_servers.docs,
    ).toEqual({
      url: "https://mcp.example.com/mcp",
      http_headers: { "X-Team": "release" },
      env_http_headers: { "X-Route": "DOCS_ROUTE" },
    });
  });

  test("the host's file is kept from agents once it holds the URL", async () => {
    const listed = (p: Awaited<ReturnType<typeof locked>>) =>
      p
        .plan()
        .files.find((each) => each.path === ".nodrail/protected.txt")!
        .content.toString()
        .split("\n");
    for (const path of [".mcp.json", ".codex", ".github/mcp.json"])
      expect(listed(await locked(files()))).toContain(path);
  });
});

describe("what plan says", () => {
  test.each([
    ["claude-code", undefined, "claude mcp login docs"],
    ["codex", codexTools, "codex mcp login docs"],
  ] as const)(
    "on %s, how to sign in, and what isn't held",
    async (runtime, bin, command) => {
      const p = await locked(files(runtime), bin?.());
      p.env.DOCS_ROUTE = SECRET;
      const { out } = await p.run("plan");
      expect(out).toContain(
        "docs: the host itself connects to the remote server https://mcp.example.com/mcp and signs in",
      );
      expect(out).toContain(`sign in yourself with \`${command}\``);
      expect(out).toContain("apply doesn't check the server's tools");
      expect(out).not.toContain(SECRET);
    },
  );

  test("Copilot is refused, not set up halfway", async () => {
    const p = await locked(files("copilot"), copilotTools());
    p.env.DOCS_ROUTE = SECRET;
    const { code, out } = await p.run("plan");
    expect(code).not.toBe(0);
    expect(out).toContain("connection docs: sign_in: host is set up for");
  });

  test("a check nothing would make is refused before anything is locked", async () => {
    for (const slot of ["input", "output"]) {
      const p = project(
        files(
          "claude-code",
          `shapes: { q: { properties: { query: { type: string, max: 40 } } } }\n${DOCS.replace("search: {}", `search: { ${slot}: q }`)}`,
        ),
      );
      const { code, err } = await p.run("policy", "lock");
      expect(code, slot).not.toBe(0);
      expect(err).toContain("connections.docs (in nodrail.yaml)");
      expect(err).toContain("can't check a declared input or output");
      expect(() => p.read("nodrail.lock.yaml")).toThrow();
    }
  });
});

test("apply never connects, and nodrail refuses to run it in the host's place", async () => {
  const p = await locked(files());
  const plan = p.plan();
  const before = globalThis.fetch;
  let asked = 0;
  globalThis.fetch = (() => {
    asked++;
    throw new Error("no");
  }) as typeof fetch;
  try {
    const [check] = await startChecks({ root: p.cwd, setup: plan, env: p.env });
    expect(check).toMatchObject({ ok: true, unverified: true });
  } finally {
    globalThis.fetch = before;
  }
  expect(asked).toBe(0);
  const folder = mkdtempSync(join(tmpdir(), "nodrail-host-run-"));
  const file = join(folder, "connections.json");
  writeFileSync(
    file,
    plan.files
      .find((each) => each.path === ".nodrail/connections.json")!
      .content.toString(),
  );
  expect(() => readConnection(file, "docs")).toThrow("sign_in: host");
});

test("a server that asks for a sign-in nothing declares says how to give it one", async () => {
  const server = createServer((_, res) => res.writeHead(401).end());
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const { port } = server.address() as AddressInfo;
    const result = await healthCheck({
      root: tmpdir(),
      name: "docs",
      spec: {
        url: `http://127.0.0.1:${port}/mcp`,
        args: [],
        env: {},
        headers: {},
        operations: { search: {} },
      },
      env: {},
    });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("sign_in: host");
  } finally {
    server.close();
  }
});

describe("once applied", () => {
  const RULES = `- rule: Search
  tool: docs
  operation: search
  resource: { kind: mcp_tool, match: any }
  effect: allow
- rule: Write anything
  tool: files
  operation: file.write
  resource: { kind: file, match: any }
  effect: allow
- rule: Any line
  tool: shell
  operation: command.compound
  resource: { kind: command, match: any }
  effect: allow
`;
  const applied = async () => {
    const p = await locked({ ...files(), "policies/base.yaml": RULES });
    p.env.DOCS_ROUTE = SECRET;
    const { code, err } = await p.run("apply", "--yes");
    expect(code, err).toBe(0);
    return p;
  };

  test("the hook judges its calls, and keeps agents from the URL", async () => {
    const p = await applied();
    const decide = async (tool_name: string, tool_input: object) => {
      const { out } = await p.runWith(
        {
          stdin: JSON.stringify({
            hook_event_name: "PreToolUse",
            session_id: "s1",
            tool_use_id: "t1",
            cwd: p.cwd,
            tool_name,
            tool_input,
          }),
        },
        "policy",
        "hook",
        join(p.cwd, ".nodrail/effective.yaml"),
        "--protect-list",
        join(p.cwd, ".nodrail/protected.txt"),
        "--connections",
        join(p.cwd, ".nodrail/connections.json"),
      );
      return out;
    };
    expect(await decide("mcp__docs__search", {})).not.toContain('"deny"');
    expect(await decide("mcp__docs__delete_all", {})).toContain(
      "delete_all isn't an operation connection docs declares",
    );
    const own = { file_path: join(p.cwd, "notes.md"), content: "{}" };
    expect(await decide("Write", own)).not.toContain('"deny"');
    const host = { ...own, file_path: join(p.cwd, ".mcp.json") };
    expect(await decide("Write", host)).toContain('"deny"');
    const line = { command: "echo '{}' > .mcp.json" };
    expect(await decide("Bash", line)).toContain('"deny"');
  });

  test("a URL changed in the host's file shows in the next plan", async () => {
    const p = await applied();
    expect((await p.run("plan")).out).toContain("0 setup changes");
    p.write(
      ".mcp.json",
      p.read(".mcp.json").replace("mcp.example.com", "other.example.com"),
    );
    expect((await p.run("plan")).out).toMatch(/[~!+] \.mcp\.json/);
  });
});

describe("policy lock", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      { cwd },
    );
  const commit = (cwd: string) => {
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", "x");
  };
  const committed = async (docs = DOCS) => {
    const p = project(files("claude-code", docs));
    git(p.cwd, "init", "-q");
    const { out } = await p.run("policy", "lock");
    commit(p.cwd);
    return { p, out };
  };
  const change = (p: ReturnType<typeof project>, from: string, to: string) =>
    writeFileSync(
      join(p.cwd, "nodrail.yaml"),
      p.read("nodrail.yaml").replace(from, to),
    );

  test("asks for level 13 and says what is lost", async () => {
    const { p, out } = await committed();
    expect(parse(p.read("nodrail.lock.yaml")).engine).toBe(13);
    expect(out).toContain(
      "+ connection docs: agents may call the remote server https://mcp.example.com/mcp (search); the host connects and signs in itself",
    );
    expect((await p.run("policy", "lock")).out).not.toContain(
      "connection docs",
    );
  });

  test.each([
    [
      "the URL",
      "mcp.example.com/mcp",
      "other.example.com/mcp",
      "the remote server is now https://other.example.com/mcp, was https://mcp.example.com/mcp",
    ],
    [
      "a plain header",
      "X-Team: release",
      "X-Team: ops-marker",
      "~ connection docs: sends another X-Team",
    ],
    [
      "a secret header",
      "DOCS_ROUTE",
      "AWS_KEY",
      "~ connection docs: sends another X-Route (secret AWS_KEY)",
    ],
    [
      "a new header",
      "X-Team: release",
      "X-Team: release\n      X-More: a",
      "+ connection docs: sends X-More",
    ],
    [
      "a header gone",
      "      X-Team: release\n",
      "",
      "- connection docs: no longer sends X-Team",
    ],
    [
      "an operation",
      "search: {}",
      "search: {}\n      delete_all: {}",
      "+ connection docs: agents may also call delete_all",
    ],
    [
      "who signs in",
      "    sign_in: host\n",
      "",
      "~ connection docs: Nodrail now connects to it",
    ],
  ])(
    "shows a change to %s, also one committed before it is locked",
    async (_, from, to, line) => {
      for (const first of [false, true]) {
        const { p } = await committed();
        change(p, from, to);
        if (first) commit(p.cwd);
        const { out } = await p.run("policy", "lock");
        expect(out, `committed first: ${first}`).toContain(line);
        expect(out).not.toContain("ops-marker");
      }
    },
  );

  test("shows one that is gone", async () => {
    const { p } = await committed();
    change(p, DOCS, "");
    expect((await p.run("policy", "lock")).out).toContain(
      "- connection docs: agents no longer call the remote server https://mcp.example.com/mcp",
    );
  });
});

describe("an administrator's settings", () => {
  const check = (managed: object) => {
    const folder = mkdtempSync(join(tmpdir(), "nodrail-managed-"));
    writeFileSync(
      join(folder, "managed-settings.json"),
      JSON.stringify(managed),
    );
    return claudeManagedChecks({
      root: folder,
      setup: { plugins: [] },
      settings: {
        agent: null,
        mcpServers: {
          docs: { type: "http", url: "https://mcp.example.com/mcp" },
        },
        plugins: { marketplaces: {}, enabled: {} },
      } as any,
      folder,
      profile: join(folder, "none"),
    }).filter((each) => !each.ok);
  };
  test("are read by the URL the host calls", () => {
    const url = (serverUrl: string) => ({ serverUrl });
    expect(
      check({ allowedMcpServers: [url("https://mcp.example.com/*")] }),
    ).toEqual([]);
    expect(check({ allowedMcpServers: [{ serverName: "docs" }] })).toEqual([]);
    expect(
      check({
        allowedMcpServers: [
          { serverName: "docs" },
          url("https://mcp.other.com/*"),
        ],
      }),
    ).toHaveLength(1);
    expect(
      check({ allowedMcpServers: [url("https://mcpxexample.com/*")] }),
    ).toHaveLength(1);
    expect(
      check({ deniedMcpServers: [url("https://*.example.com/*")] }),
    ).toHaveLength(1);
  });
});
