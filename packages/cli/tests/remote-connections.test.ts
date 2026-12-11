// Remote connections: an MCP server at an https URL, in place of a command.
// Each host starts `nodrail connection run` as for any connection; Nodrail
// carries the messages to the declared URL, its secret headers read only then.
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { parse as parseToml } from "smol-toml";
import { parse } from "yaml";
import { describe, expect, test } from "vitest";
import { connectionsField } from "@nodrail/sdk/yaml";
import {
  bridgeRemote,
  remoteHeaders,
  remoteTools,
} from "../src/connectors/mcp-http.ts";
import { CONNECTIONS_FILE } from "../src/setup/connections.ts";
import {
  codexTools,
  copilotTools,
  locked,
  project,
  RESOURCES,
} from "./support/setup-project.ts";

const SECRET = "marker-remote-9c1e-not-for-files";

const REMOTE = `connections:
  docs:
    url: https://mcp.example.com/mcp
    bearer: { fromEnv: DOCS_TOKEN }
    headers:
      X-Team: release
    operations:
      search: {}
`;

const files = (runtime = "claude-code") => ({
  ...RESOURCES,
  "nodrail.yaml": `${RESOURCES["nodrail.yaml"].replace("runtime: claude-code", `runtime: ${runtime}`)}${REMOTE}`,
});

const spec = (fields: object) =>
  connectionsField.safeParse({
    docs: { operations: { search: {} }, ...fields },
  });

describe("a remote connection's declaration", () => {
  test("is an https URL, with headers and a bearer, never with a command", () => {
    expect(spec({ url: "https://mcp.example.com/mcp" }).success).toBe(true);
    for (const [fields, message] of [
      [{ url: "http://mcp.example.com/mcp" }, "An https:// URL"],
      [{ url: "https://user:pw@mcp.example.com/" }, "An https:// URL"],
      [{ url: "https://x.example.com/", command: "node" }, "not both"],
      [{}, "Say command"],
      [
        { url: "https://x.example.com/", env: { A: "b" } },
        "takes headers, not args, env or data",
      ],
      [{ command: "node", headers: { A: "b" } }, "headers and bearer are for"],
      [
        { command: "node", bearer: { fromEnv: "T" } },
        "headers and bearer are for",
      ],
      [
        {
          url: "https://x.example.com/",
          bearer: { fromEnv: "T" },
          headers: { authorization: "x" },
        },
        "not both",
      ],
      [
        { url: "https://x.example.com/", headers: { "Mcp-Session-Id": "x" } },
        "Nodrail sets that header itself",
      ],
    ] as const) {
      const result = spec(fields);
      expect(result.success, JSON.stringify(fields)).toBe(false);
      expect(JSON.stringify(result.error?.issues)).toContain(message);
    }
  });
});

describe("a remote connection on each host", () => {
  test("plan names the URL and the secret, and no host file holds either", async () => {
    const p = await locked(files());
    p.env.DOCS_TOKEN = SECRET;
    const { code, out } = await p.run("plan");
    expect(code, out).toBe(0);
    expect(out).toContain(
      "docs: calls the remote server https://mcp.example.com/mcp, the only URL it reaches; sends a bearer token (secret DOCS_TOKEN), X-Team. Operations: search",
    );
    expect(out).toContain(
      "✓ secret DOCS_TOKEN: set; given only to connection docs",
    );
  });

  test.each([
    ["claude-code", ".mcp.json", undefined],
    ["codex", ".codex/config.toml", codexTools],
    ["copilot", ".github/mcp.json", copilotTools],
  ] as const)(
    "on %s the host runs nodrail, which alone knows the URL",
    async (runtime, file, bin) => {
      const p = await locked(files(runtime), bin?.());
      const plan = p.plan();
      const merged = plan.merged[file];
      const text = merged
        ? JSON.stringify(merged)
        : plan.files.find((each) => each.path === file)!.content.toString();
      const entry = file.endsWith(".toml")
        ? (parseToml(text) as any).mcp_servers.docs
        : (JSON.parse(text).mcpServers ?? JSON.parse(text).servers).docs;
      expect(entry.args).toEqual(
        expect.arrayContaining(["connection", "run", "docs"]),
      );
      expect(text).not.toContain("mcp.example.com");
      expect(text).toContain("DOCS_TOKEN");
      const connections = plan.files.find(
        (each) => each.path === CONNECTIONS_FILE,
      )!;
      expect(
        JSON.parse(connections.content.toString()).connections.docs,
      ).toEqual(
        expect.objectContaining({ url: "https://mcp.example.com/mcp" }),
      );
      expect(connections.content.toString()).not.toContain(SECRET);
    },
  );

  test("the lock asks for engine level 9, and the review shows the new server as a permission change", async () => {
    const p = project(files());
    const { out } = await p.run("policy", "lock");
    expect(out).toContain(
      "+ connection docs: agents may call the remote server https://mcp.example.com/mcp (search)",
    );
    expect(parse(p.read("nodrail.lock.yaml")).engine).toBe(9);
    const local = project();
    await local.run("policy", "lock");
    expect(parse(local.read("nodrail.lock.yaml")).engine).toBeLessThan(9);
  });
});

/**
 * A remote MCP server over streamable HTTP: initialize answered as JSON with
 * a session, everything else as an event stream. It records what it got.
 */
async function stub() {
  const seen: { method?: string; headers: IncomingMessage["headers"] }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.url === "/moved") {
        res.writeHead(302, { location: "/mcp" }).end();
        return;
      }
      if (req.method === "DELETE") {
        seen.push({ method: "DELETE", headers: req.headers });
        res.writeHead(200).end();
        return;
      }
      const message = JSON.parse(body);
      seen.push({ method: message.method, headers: req.headers });
      if (message.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      if (message.method === "initialize") {
        res
          .writeHead(200, {
            "content-type": "application/json",
            "mcp-session-id": "s-1",
          })
          .end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              result: {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: "docs", version: "1" },
              },
            }),
          );
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            tools: [{ name: "search", inputSchema: { type: "object" } }],
          },
        })}\n\n`,
      );
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, seen, close: () => server.close() };
}

describe("nodrail connection run, for a remote server", () => {
  test("carries each message to the URL with its headers and session, and the answers back", async () => {
    const remote = await stub();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const lines: string[] = [];
    stdout.on("data", (chunk) =>
      lines.push(...String(chunk).trim().split("\n")),
    );
    const headers = remoteHeaders(
      {
        url: "https://x.example.com/",
        bearer: { fromEnv: "DOCS_TOKEN" },
        headers: { "X-Team": "release" },
        args: [],
        env: {},
        operations: { search: {} },
      },
      { DOCS_TOKEN: SECRET },
    );
    const done = bridgeRemote({
      url: `${remote.url}/mcp`,
      headers,
      stdin,
      stdout,
    });
    stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`,
    );
    stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    );
    stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`,
    );
    stdin.end();
    await done;
    remote.close();
    const replies = lines.map((line) => JSON.parse(line));
    expect(replies.map((reply) => reply.id)).toEqual([1, 2]);
    expect(replies[1].result.tools[0].name).toBe("search");
    const [initialize, ...rest] = remote.seen;
    expect(initialize!.headers.authorization).toBe(`Bearer ${SECRET}`);
    expect(initialize!.headers["x-team"]).toBe("release");
    expect(initialize!.headers["mcp-session-id"]).toBeUndefined();
    for (const each of rest) {
      expect(each.headers["mcp-session-id"]).toBe("s-1");
      expect(each.headers["mcp-protocol-version"]).toBe("2025-06-18");
    }
    expect(remote.seen.at(-1)!.method).toBe("DELETE");
  });

  test("apply's check lists its tools; a redirect is refused, its headers never sent on", async () => {
    const remote = await stub();
    const tools = await remoteTools<{ name: string }>(
      `${remote.url}/mcp`,
      {},
      5000,
    );
    expect(tools.map((tool) => tool.name)).toEqual(["search"]);
    await expect(
      remoteTools(`${remote.url}/moved`, { authorization: "Bearer x" }, 5000),
    ).rejects.toThrow("can't be reached");
    expect(
      remote.seen.filter((each) => each.method === "initialize"),
    ).toHaveLength(1);
    remote.close();
  });
});

describe("nodrail import, of a remote server", () => {
  const agent = `---\nname: helper\ndescription: Helps.\ntools: Read, mcp__docs__search\n---\nHelp.\n`;

  test("carries its URL, and its headers by the variables they name", async () => {
    const p = project({
      ".claude/agents/helper.md": agent,
      ".mcp.json": JSON.stringify({
        mcpServers: {
          docs: {
            type: "http",
            url: "https://mcp.example.com/mcp",
            headers: {
              Authorization: "Bearer ${DOCS_TOKEN}",
              "X-Team": "${TEAM}",
              "X-Plain": "written-in",
            },
          },
        },
      }),
    });
    const { code, out } = await p.run("import", "--yes");
    expect(code, out).toBe(0);
    expect(out).toContain(
      "header X-Plain had a value written in; Nodrail never copies one, and reads it from the environment variable X_PLAIN",
    );
    expect(out).not.toContain("written-in");
    expect(parse(p.read("nodrail.yaml")).connections.docs).toEqual({
      url: "https://mcp.example.com/mcp",
      bearer: { fromEnv: "DOCS_TOKEN" },
      headers: {
        "X-Team": { fromEnv: "TEAM" },
        "X-Plain": { fromEnv: "X_PLAIN" },
      },
      operations: { search: {} },
    });
  });

  test("from Codex, with its bearer and header variables; an http:// or SSE server isn't carried", async () => {
    const p = project({
      ".codex/agents/helper.toml": `name = "helper"\ndescription = "Helps."\ndeveloper_instructions = "Help."\n`,
      ".claude/agents/helper.md": agent,
      ".codex/config.toml": `[mcp_servers.docs]
url = "https://mcp.example.com/mcp"
bearer_token_env_var = "DOCS_TOKEN"
env_http_headers = { "X-Team" = "TEAM" }

[mcp_servers.plain]
url = "http://mcp.example.com/mcp"
`,
      ".mcp.json": JSON.stringify({
        mcpServers: {
          docs: {
            type: "http",
            url: "https://mcp.example.com/mcp",
            headers: {
              Authorization: "Bearer ${DOCS_TOKEN}",
              "X-Team": "${TEAM}",
            },
          },
          old: { type: "sse", url: "https://mcp.example.com/sse" },
        },
      }),
    });
    const { out } = await p.run("import", "--dry-run");
    expect(out).toContain("+ docs");
    expect(out).toContain(
      "server plain is at http://mcp.example.com/mcp; a Nodrail connection reaches only an https:// URL, so it isn't carried",
    );
    expect(out).toContain(
      "server old is an SSE server; Nodrail reaches a remote server over streamable HTTP, so it isn't carried",
    );
    expect(out).not.toContain("Two MCP servers are named docs");
  });
});
