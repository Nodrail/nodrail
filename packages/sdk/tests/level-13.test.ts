// Engine level 13: an engine below it refuses a policy that asks for it, as
// this one refuses a newer level, and the hook then blocks every call. A
// hook at level 13 whose control plane is older blocks what that control
// plane doesn't answer. Each meaning the level adds has tests of its own.
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { STOP_GRACE_MS, unansweredReasons } from "../src/hook-unreachable.ts";
import { CONTROL_PLANE_FEATURES } from "../src/protocol.ts";
import * as protocol from "../src/protocol.ts";
import {
  compilePolicies,
  ENGINE_VERSION,
  SHARED_ENGINE_LEVEL,
  usesLevel13,
} from "../src/yaml.ts";
import {
  HOOK_DESTINATION,
  writeHookConnection,
} from "./support/hook-connection.ts";

const at = (level: number, rest = "") => `- required_engine_version: ${level}
- rule: Run commands
  tool: shell
  operation: command.run
  resource: { kind: command, match: any }
  effect: allow
${rest}`;
const limit = (fields: string) => `- run_limit: Heavy suites
  id: heavy
  max_active_runs: 2
${fields}`;

const compile = (text: string) =>
  compilePolicies([{ name: "rules.yaml", text }]);
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const remove of cleanup.splice(0).reverse()) await remove();
});

const SDK = fileURLToPath(new URL("..", import.meta.url));

/** One call through the hook of the engine in `sdk`, as a host runs it. */
async function hook(
  policy: string,
  { sdk = SDK, url }: { sdk?: string; url?: string } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "nodrail-level-13-"));
  // The hook's detached sender may still be finishing: Windows waits for it.
  cleanup.push(() =>
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 100,
    }),
  );
  const rules = join(root, "rules.yaml");
  writeFileSync(rules, policy);
  const connect = url ? writeHookConnection(root, policy, "on") : null;
  const child = spawn(
    process.execPath,
    [
      "--import",
      import.meta.resolve("tsx"),
      join(sdk, "src/cli.ts"),
      "hook",
      ...(connect ? ["--connect", connect] : []),
      rules,
    ],
    {
      // Not the folder removed after the test, which its sender would hold.
      cwd: tmpdir(),
      env: {
        PATH: process.env.PATH,
        HOME: root,
        USERPROFILE: root,
        SystemRoot: process.env.SystemRoot,
        HOST_TOKEN: "test-token",
        NODRAIL_RUN: "shared",
        NODRAIL_LEDGER: join(root, "runs"),
        ...(url ? { NODRAIL_URL: url } : {}),
      },
    },
  );
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (out += chunk));
  child.stdin.end(
    JSON.stringify({
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "ls" },
      tool_use_id: "t1",
      session_id: "s1",
      cwd: root,
    }),
  );
  const code = await new Promise((resolve) => child.on("close", resolve));
  return { blocked: code === 2 || out.includes('"deny"'), out };
}

describe("a policy that asks for engine level 13", () => {
  test("compiles here, to what it says without it", () => {
    expect(SHARED_ENGINE_LEVEL).toBe(13);
    expect(ENGINE_VERSION).toBeGreaterThanOrEqual(13);
    const [asked, plain] = [compile(at(13)), compile(at(3))];
    if (!asked.ok || !plain.ok) throw new Error("expected both to compile");
    expect(asked.document).toEqual(plain.document);
  });

  test("an engine below the level a policy asks for refuses it, and its hook blocks the call", async () => {
    expect((await hook(at(ENGINE_VERSION))).blocked).toBe(false);
    const newer = await hook(at(ENGINE_VERSION + 1));
    expect(newer.blocked).toBe(true);
    expect(newer.out).toContain(
      `needs engine version ${ENGINE_VERSION + 1}; this is ${ENGINE_VERSION}`,
    );
  });

  // NODRAIL_LEVEL_12_TREE=<a checkout of @nodrail/sdk@0.17.0 or older, with
  // node_modules> runs that release's own hook.
  test.skipIf(!process.env.NODRAIL_LEVEL_12_TREE)(
    "a released hook below level 13 blocks the call",
    async () => {
      const sdk = join(process.env.NODRAIL_LEVEL_12_TREE!, "packages/sdk");
      expect((await hook(at(8), { sdk })).blocked).toBe(false);
      const refused = await hook(at(13), { sdk });
      expect(refused.blocked).toBe(true);
      expect(refused.out).toContain("needs engine version 13; this is 12");
    },
    30_000,
  );
});

test("a policy that says nothing new isn't said to use the level", () => {
  const result = compile(
    at(13, limit("  across: machine\n  count: sessions\n  wait: 5\n")),
  );
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  expect(usesLevel13(result.document)).toBe(false);
});

test("the names of features to come are said apart from what a server reads today", () => {
  const names = [
    protocol.GATE_QUERY_FEATURE,
    protocol.LIMIT_CALLS_FEATURE,
    protocol.EVIDENCE_KEYED_FEATURE,
    protocol.LIMIT_RETRY_AFTER_FEATURE,
    protocol.RUN_UNANSWERED_FEATURE,
    protocol.ACCESS_SIGNED_FEATURE,
  ];
  expect(new Set(names).size).toBe(6);
  for (const name of names)
    expect(CONTROL_PLANE_FEATURES as readonly string[]).not.toContain(name);
});

test("how long an answer stands in for one is said once, and said as it is", () => {
  expect(STOP_GRACE_MS).toBe(30_000);
  expect(unansweredReasons.unconfirmed).toContain(
    `in the last ${STOP_GRACE_MS / 1000} seconds`,
  );
});

/** A control plane from before any feature: no capabilities, 404 for the rest. */
async function olderServer(policy: string) {
  const state = { answers: true, asked: [] as string[] };
  const server: Server = createServer((request, response) => {
    const path = new URL(request.url!, "http://x").pathname;
    state.asked.push(path);
    const body = path.endsWith("/runtime/policy")
      ? {
          source: {
            text: policy,
            digest: createHash("sha256").update(policy).digest("hex"),
          },
        }
      : path.endsWith("/runtime/access")
        ? {
            agent: "main",
            paused: false,
            workspace: "example",
            environment: "dev",
            project_id: null,
          }
        : null;
    const status = !state.answers ? 503 : body ? 200 : 404;
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(status === 200 ? body : {}));
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  cleanup.push(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { state, url };
}

test("a level 13 hook with an older control plane blocks what it doesn't answer", async () => {
  const policy = at(13, limit("  across: environment\n"));
  const { state, url } = await olderServer(policy);
  const { url: before } = HOOK_DESTINATION;
  HOOK_DESTINATION.url = url;
  cleanup.push(() => (HOOK_DESTINATION.url = before));
  const answered = await hook(policy, { url });
  expect(answered.out).not.toContain('"deny"');
  expect(answered.blocked).toBe(false);
  expect(state.asked).toContain("/api/v1/runtime/access");
  state.answers = false;
  expect((await hook(policy, { url })).blocked).toBe(true);
}, 30_000);
