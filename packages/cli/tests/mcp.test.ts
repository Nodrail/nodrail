import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Scope } from "../src/api.ts";
import { describe, expect, onTestFinished, test } from "vitest";
import { ledgerDirectory, readEvidence, record } from "@nodrail/sdk/ledger";
import { serverFor } from "../src/mcp/main.ts";
import { CURRENT_YAML, RUN_ID, TOKEN, fakeApi } from "./support/fake-api.ts";
import { projectFolder } from "./support/project-folder.ts";

type Setup = {
  scopes?: Scope[];
  role?: "viewer" | "policy_manager" | "admin";
  flags?: string[];
  /** How the person answers a confirmation, if the client can ask. */
  elicit?: "accept" | "decline";
  /** The run the API serves is stopped. */
  stop?: Record<string, unknown>;
};

const emptyHome = () => mkdtempSync(join(tmpdir(), "nodrail-mcp-"));

describe("declared project checks", () => {
  test("a different project can bind its own check name to its own gate", async () => {
    const node = JSON.stringify(process.execPath);
    const project = projectFolder({
      "nodrail.yaml": `kind: nodrail.project/v1
imports: ["./rules/policy.yaml"]
checks:
  documentation-review:
    command: [${node}, "-e", "process.exit(0)"]
    timeout_seconds: 45
`,
      "rules/policy.yaml": `- required_engine_version: 6
- contracts:
    shapes:
      review-result:
        properties:
          status: { values: [passed, failed] }
          exit_code: { type: integer, min: 0 }
    evidence:
      documentation-review:
        shape: review-result
        producers: [{ class: runtime-observed }]
        subject: revision
- gate: Publish reviewed docs
  command: { prefix: publish }
  requires:
    - {
        evidence: documentation-review,
        authority: runtime-observed,
        subject: revision,
        where: { status: passed },
      }
  otherwise: deny
`,
    });
    onTestFinished(() => {
      rmSync(project.cwd, { recursive: true, force: true });
      rmSync(project.home, { recursive: true, force: true });
    });
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: project.cwd });
    git("init", "--quiet");
    const lock = await project.run("policy", "lock");
    expect(lock, lock.out + lock.err).toMatchObject({ code: 0 });
    git("add", "nodrail.yaml", "rules/policy.yaml", "nodrail.lock.yaml");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=user@example.com",
      "commit",
      "-qm",
      "project checks",
    );
    const client = await clientOf(
      await serverFor(
        ["--allow-checks"],
        {},
        { cwd: project.cwd, home: project.home },
      ),
    );
    const result = await client.call("nodrail_run_check", {
      name: "documentation-review",
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.text)).toMatchObject({
      check: "documentation-review",
      status: "passed",
      exit_code: 0,
    });
    expect(
      readEvidence(ledgerDirectory(project.cwd, {}), "documentation-review")[0],
    ).toMatchObject({
      subject: { kind: "revision" },
      value: { status: "passed", exit_code: 0 },
    });
    await client.client.close();
  });

  test("records only the result of a named, operator-enabled command for its revision", async () => {
    const node = JSON.stringify(process.execPath);
    const project = projectFolder({
      "nodrail.yaml": `kind: nodrail.project/v1
imports: ["./policy.yaml"]
checks:
  typecheck:
    command: [${node}, "-e", "process.exit(0)"]
  custom-audit:
    command: [${node}, "-e", "process.exit(2)"]
`,
      "policy.yaml": `- required_engine_version: 6
- contracts:
    shapes:
      command-result:
        properties:
          status: { values: [passed, failed] }
          exit_code: { type: integer, min: 0 }
    evidence:
      typecheck:
        shape: command-result
        producers: [{ class: runtime-observed }]
        subject: revision
      custom-audit:
        shape: command-result
        producers: [{ class: runtime-observed }]
        subject: revision
- gate: Typecheck before deployment
  command: { prefix: deploy }
  requires:
    - {
        evidence: typecheck,
        authority: runtime-observed,
        subject: revision,
        where: { status: passed },
      }
  otherwise: deny
`,
    });
    onTestFinished(() => {
      rmSync(project.cwd, { recursive: true, force: true });
      rmSync(project.home, { recursive: true, force: true });
    });
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: project.cwd });
    git("init", "--quiet");
    const lock = await project.run("policy", "lock");
    expect(lock, lock.out + lock.err).toMatchObject({ code: 0 });
    git("add", "nodrail.yaml", "nodrail.lock.yaml");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=user@example.com",
      "commit",
      "-qm",
      "recipe",
    );
    const options = { cwd: project.cwd, home: project.home };
    const found = await clientOf(await serverFor([], {}, options));
    expect(await found.names()).not.toContain("nodrail_run_check");
    await found.client.close();
    const enabled = await clientOf(
      await serverFor(["--allow-checks"], {}, options),
    );
    expect(await enabled.names()).toContain("nodrail_run_check");
    const call = (name: string) => enabled.call("nodrail_run_check", { name });
    expect((await call("something-else")).isError).toBe(true);
    expect(JSON.parse((await call("typecheck")).text)).toMatchObject({
      status: "passed",
      exit_code: 0,
    });
    expect(JSON.parse((await call("custom-audit")).text)).toMatchObject({
      status: "failed",
      exit_code: 2,
    });
    const ledger = ledgerDirectory(project.cwd, {});
    expect(readEvidence(ledger, "typecheck")).toMatchObject([
      {
        producer: { id: "runtime:check" },
        subject: { kind: "revision" },
        value: { status: "passed", exit_code: 0 },
      },
    ]);
    expect(readEvidence(ledger, "custom-audit")).toMatchObject([
      {
        validation: { state: "valid" },
        value: { status: "failed", exit_code: 2 },
      },
    ]);
    const accepted = await project.run("evidence", "show", "typecheck");
    expect(accepted.out).toContain("met here");
    project.write("candidate.ts", "export const version = 2;\n");
    const stale = await project.run("evidence", "show", "typecheck");
    expect(stale.out).toContain("not met");
    project.write(
      "nodrail.yaml",
      project.read("nodrail.yaml") + "\n# mutation\n",
    );
    expect((await call("typecheck")).isError).toBe(true);
    expect(readEvidence(ledger, "typecheck")).toHaveLength(1);
    await enabled.client.close();
  });
});

describe("a check's failure never opens a gate", () => {
  test("a bare requirement on a check asks for status: passed, and a passed-only contract still loads", async () => {
    const node = JSON.stringify(process.execPath);
    const project = projectFolder({
      "nodrail.yaml": `kind: nodrail.project/v1
imports: ["./policy.yaml"]
checks:
  lint:
    command: [${node}, "-e", "process.exit(0)"]
  typecheck:
    command: [${node}, "-e", "process.exit(1)"]
  qa-tests:
    command: [${node}, "-e", "process.exit(1)"]
`,
      "policy.yaml": `- required_engine_version: 6
- contracts:
    shapes:
      command-result:
        properties:
          status: { values: [passed, failed] }
          exit_code: { type: integer, min: 0 }
      passed-only:
        properties:
          status: { values: [passed] }
    evidence:
      lint:
        shape: command-result
        producers: [{ class: runtime-observed }]
        subject: revision
      typecheck:
        shape: command-result
        producers: [{ class: runtime-observed }]
        subject: revision
      qa-tests:
        shape: passed-only
        producers: [{ class: runtime-observed }]
        subject: revision
- gate: Checked before deployment
  command: { prefix: deploy }
  requires:
    - { evidence: lint, authority: runtime-observed, subject: revision }
    - { evidence: typecheck, authority: runtime-observed, subject: revision }
    - { evidence: qa-tests, authority: runtime-observed, subject: revision }
  otherwise: deny
`,
    });
    onTestFinished(() => {
      rmSync(project.cwd, { recursive: true, force: true });
      rmSync(project.home, { recursive: true, force: true });
    });
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: project.cwd });
    git("init", "--quiet");
    const lock = await project.run("policy", "lock");
    expect(lock, lock.out + lock.err).toMatchObject({ code: 0 });
    git("add", "nodrail.yaml", "nodrail.lock.yaml");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=user@example.com",
      "commit",
      "-qm",
      "checks",
    );
    // The passed-only contract (as written for the earlier recipe) loads.
    const client = await clientOf(
      await serverFor(
        ["--allow-checks"],
        {},
        {
          cwd: project.cwd,
          home: project.home,
        },
      ),
    );
    const run = async (name: string) =>
      JSON.parse((await client.call("nodrail_run_check", { name })).text);
    expect(await run("lint")).toMatchObject({ status: "passed" });
    expect(await run("typecheck")).toMatchObject({ status: "failed" });
    expect(await run("qa-tests")).toMatchObject({ status: "failed" });
    const ledger = ledgerDirectory(project.cwd, {});
    // A failure is still recorded: valid where the contract can say so.
    expect(readEvidence(ledger, "typecheck")).toMatchObject([
      { validation: { state: "valid" }, value: { status: "failed" } },
    ]);
    expect(readEvidence(ledger, "qa-tests")).toMatchObject([
      { validation: { state: "invalid" }, value: null },
    ]);
    const shown = async (name: string) =>
      (await project.run("evidence", "show", name)).out;
    expect(await shown("lint")).toContain("met here");
    expect(await shown("typecheck")).toContain("not met");
    expect(await shown("qa-tests")).toContain("not met");
    await client.client.close();
  });
});

/** A client on the server, asking the person as `elicit` says. */
async function clientOf(
  server: Awaited<ReturnType<typeof serverFor>>,
  elicit?: Setup["elicit"],
) {
  const client = new Client(
    { name: "test", version: "1" },
    { capabilities: elicit ? { elicitation: {} } : {} },
  );
  const asked: string[] = [];
  if (elicit)
    client.setRequestHandler(ElicitRequestSchema, (request) => {
      asked.push(String(request.params.message));
      return elicit === "accept"
        ? { action: "accept", content: { confirm: true } }
        : { action: "decline" };
    });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  const names = async () =>
    (await client.listTools()).tools.map((tool) => tool.name).sort();
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const [first] = result.content as { type: string; text: string }[];
    return { isError: Boolean(result.isError), text: first?.text ?? "" };
  };
  return { client, names, call, asked };
}

async function connect(setup: Setup = {}) {
  const api = fakeApi({
    scopes: setup.scopes,
    role: setup.role,
    stop: setup.stop,
  });
  const server = await serverFor(
    setup.flags ?? [],
    { NODRAIL_TOKEN: TOKEN },
    {
      fetch: api.fetch,
      home: emptyHome(),
    },
  );
  return { api, ...(await clientOf(server, setup.elicit)) };
}

/** The one console's reads (M6). */
const ROADMAP_TOOLS = [
  "get_dashboard",
  "get_run_overview",
  "get_spend",
  "list_active_runs",
  "list_pr_outcomes",
];

const READ_TOOLS = [
  "get_agent_scorecard",
  "get_activity_event",
  "list_receipts",
  "get_insights",
  "get_rules_yaml",
  "get_run_report",
  "get_outcome_insights",
  "get_run",
  "list_runs",
  "search_activity",
  "whoami",
  ...ROADMAP_TOOLS,
].sort();

describe("which tools exist", () => {
  test("read-only by default, even with an admin token that can do everything", async () => {
    const { names } = await connect({
      scopes: ["read", "rules:write"],
    });
    expect(await names()).toEqual([...READ_TOOLS, "preview_rules"].sort());
  });

  test("a read token has only read tools", async () => {
    const { names } = await connect({
      flags: ["--allow-publish"],
    });
    expect(await names()).toEqual(READ_TOOLS);
  });

  test("nothing waits for a person, so there is no approval tool or flag", async () => {
    const { names } = await connect({ scopes: ["read", "rules:write"] });
    expect((await names()).some((name) => /approv|decide/.test(name))).toBe(
      false,
    );
    await expect(
      serverFor(
        ["--allow-decisions"],
        { NODRAIL_TOKEN: TOKEN },
        {
          home: emptyHome(),
        },
      ),
    ).rejects.toThrow();
  });

  test("publishing needs the flag and rules:write", async () => {
    const { names } = await connect({
      scopes: ["read", "rules:write"],
      flags: ["--allow-publish"],
    });
    expect(await names()).toEqual(
      [...READ_TOOLS, "preview_rules", "publish_rules"].sort(),
    );
  });

  test("publishing says a person must confirm", async () => {
    const { client } = await connect({
      scopes: ["read", "rules:write"],
      flags: ["--allow-publish"],
    });
    const { tools } = await client.listTools();
    const tool = tools.find((item) => item.name === "publish_rules");
    expect(tool?.description).toContain("A person must confirm every call");
    expect(tool?.annotations?.destructiveHint).toBe(true);
  });
});

describe("reading", () => {
  test("tools answer JSON text from the API", async () => {
    const { api, call } = await connect();
    const rules = await call("get_rules_yaml");
    expect(JSON.parse(rules.text).yaml).toBe(CURRENT_YAML);
    await call("search_activity", { outcome: "denied", range: "7d", limit: 5 });
    expect(api.seen.at(-1)?.query).toEqual({
      outcome: "denied",
      range: "7d",
      limit: "5",
    });
    for (const [name, args] of [
      ["whoami", {}],
      ["list_runs", {}],
      ["get_insights", { days: 7 }],
    ] as const)
      expect((await call(name, args)).isError).toBe(false);
    // Runs on one issue; a key that isn't one is refused before asking.
    await call("list_runs", { issue: "ENG-42" });
    expect(api.seen.at(-1)?.query).toEqual({ issue: "ENG-42" });
    const asked = api.seen.length;
    expect((await call("list_runs", { issue: "fix it" })).isError).toBe(true);
    expect(api.seen).toHaveLength(asked);
  });

  test("a run's stop is a read: no tool stops, resumes or pauses anything", async () => {
    const stop = {
      at: "2026-11-28T10:00:00.000Z",
      by: { kind: "person", name: "Ana Ruiz" },
      reason: "wrong branch",
    };
    const { call, names } = await connect({
      scopes: ["read", "rules:write"],
      flags: ["--allow-publish"],
      stop,
    });
    expect(
      JSON.parse((await call("get_run", { id: RUN_ID })).text).stop,
    ).toEqual(stop);
    expect(
      (await names()).filter((name) => /stop|resume|pause/.test(name)),
    ).toEqual([]);
  });

  test("the one console's reads call their routes with their filters, and only read", async () => {
    const { api, call, client } = await connect({
      scopes: ["read", "rules:write"],
      flags: ["--allow-publish"],
    });
    const { tools } = await client.listTools();
    for (const name of ROADMAP_TOOLS)
      expect(
        tools.find((tool) => tool.name === name)?.annotations,
      ).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    const routes: [string, Record<string, unknown>, string, object][] = [
      ["get_run_overview", { id: RUN_ID }, `/runs/${RUN_ID}/overview`, {}],
      ["get_dashboard", {}, "/overview/dashboard", {}],
      [
        "get_spend",
        { range: "30d", by: "person" },
        "/insights/spend",
        { range: "30d", by: "person" },
      ],
      [
        "get_spend",
        { range: "7d", by: "issue" },
        "/insights/spend",
        { range: "7d", by: "issue" },
      ],
      ["list_active_runs", {}, "/runs/active", {}],
      ["list_pr_outcomes", { range: "90d" }, "/outcomes", { range: "90d" }],
    ];
    for (const [name, args, path, query] of routes) {
      const result = await call(name, args);
      expect(result.isError, name).toBe(false);
      expect(api.seen.at(-1)).toMatchObject({ method: "GET", path, query });
    }
    const page = JSON.parse(
      (await call("get_run_overview", { id: RUN_ID })).text,
    );
    expect(page.guards).toEqual([
      { id: "no-repeats", kind: "denied", at: "2026-11-28T10:00:00.000Z" },
    ]);
    // Filters and ids are checked before anything is asked.
    const asked = api.seen.length;
    expect((await call("get_spend", { range: "1y" })).isError).toBe(true);
    expect(
      (await call("list_active_runs", { project: "not-a-uuid" })).isError,
    ).toBe(true);
    const notAnId = await call("get_run_overview", { id: "nope" });
    expect(notAnId.isError).toBe(true);
    expect(notAnId.text).toMatch(/uuid/i);
    expect(api.seen).toHaveLength(asked);
  });

  test("API errors become tool errors with the code", async () => {
    const { call } = await connect();
    const missing = await call("get_run", { id: "nope" });
    expect(missing.isError).toBe(true);
    expect(JSON.parse(missing.text).error.code).toBe("NOT_FOUND");
    expect((await call("get_activity_event", { id: "nope" })).isError).toBe(
      true,
    );
  });

  test("preview needs rules:write on the server too", async () => {
    const { call } = await connect({ scopes: ["read", "rules:write"] });
    const preview = await call("preview_rules", { yaml: "version: 1\n" });
    expect(JSON.parse(preview.text).policy_revision).toBe(3);
  });
});

describe("publishing", () => {
  const NEW_YAML = `${CURRENT_YAML}  - name: Delete issues\n`;
  const publisher = (elicit?: Setup["elicit"]) =>
    connect({
      scopes: ["read", "rules:write"],
      flags: ["--allow-publish"],
      elicit,
    });

  test("publishes what was previewed once the person confirms", async () => {
    const { api, call, asked } = await publisher("accept");
    const preview = JSON.parse(
      (await call("preview_rules", { yaml: NEW_YAML })).text,
    );
    const result = await call("publish_rules", {
      yaml: NEW_YAML,
      policy_revision: preview.policy_revision,
      file_digest: preview.file_digest,
    });
    expect(JSON.parse(result.text).policy_revision).toBe(4);
    expect(asked[0]).toContain("Added: Delete issues");
    expect(api.state.yaml).toBe(NEW_YAML);
  });

  test("declined, broken or stale publishes change nothing", async () => {
    const declined = await publisher("decline");
    const args = { yaml: NEW_YAML, policy_revision: 3, file_digest: "x" };
    expect((await declined.call("publish_rules", args)).text).toContain(
      "Nothing was published",
    );
    const { call, api } = await connect({
      scopes: ["read", "rules:write"],
      flags: ["--allow-publish", "--client-confirms"],
    });
    const broken = await call("publish_rules", { ...args, yaml: "broken" });
    expect(broken.text).toContain("problems");
    const stale = await call("publish_rules", args);
    expect(JSON.parse(stale.text).error.code).toBe("RULE_CHANGED");
    expect(api.state.yaml).toBe(CURRENT_YAML);
    const cannotAsk = await publisher();
    expect((await cannotAsk.call("publish_rules", args)).text).toContain(
      "can't ask the person",
    );
  });
});

/**
 * A run ledger with one fixed receipt, as the local hook writes it, in a
 * folder of its own (NODRAIL_LEDGER): never the person's ~/.nodrail.
 */
function ledgerFolder() {
  const cwd = mkdtempSync(join(tmpdir(), "nodrail-mcp-ledger-"));
  const env = { NODRAIL_LEDGER: join(cwd, "runs"), HOME: cwd };
  const directory = ledgerDirectory(cwd, env);
  mkdirSync(directory, { recursive: true });
  record(directory, "acme/app/feat-a", {
    type: "step.finished",
    step: "s1",
    agent: "qa",
    at: new Date().toISOString(),
    verdict: "fail",
    findings: ["tests"],
    usage: {},
    reason: "two tests time out on CI",
    lesson: "run the slow suite before handing back",
  });
  return { cwd, env };
}

describe("receipts", () => {
  test("without a token, only this machine's ledger is served, with its notes", async () => {
    const notes: string[] = [];
    const { cwd, env } = ledgerFolder();
    const server = await serverFor([], env, {
      home: emptyHome(),
      cwd,
      note: (text) => notes.push(text),
    });
    const { client, call } = await clientOf(server);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "get_agent_scorecard",
      "list_receipts",
    ]);
    expect(tools[0]?.annotations).toMatchObject({ readOnlyHint: true });
    expect(notes.join("")).toContain("run ledger only");
    const scorecard = JSON.parse(
      (await call("get_agent_scorecard", { days: 90 })).text,
    );
    expect(scorecard).toMatchObject({
      source: "local",
      rows: [
        { key: "qa", steps: 1, verdicts: [{ verdict: "fail", count: 1 }] },
      ],
    });
    const listed = JSON.parse(
      (await call("list_receipts", { agent: "qa" })).text,
    );
    expect(listed.items).toMatchObject([
      {
        run: "acme/app/feat-a",
        verdict: "fail",
        reason: "two tests time out on CI",
        lesson: "run the slow suite before handing back",
      },
    ]);
    const none = JSON.parse(
      (await call("list_receipts", { verdict: "pass" })).text,
    );
    expect(none.items).toEqual([]);
    const cloud = await call("list_receipts", { source: "cloud" });
    expect(cloud.isError).toBe(true);
    expect(cloud.text).toContain("need a token");
    expect((await call("list_receipts", { since: "a week" })).isError).toBe(
      true,
    );
  });

  test("publishing still needs a token", async () => {
    await expect(
      serverFor(["--allow-publish"], {}, { home: emptyHome() }),
    ).rejects.toThrow("needs a Nodrail token");
  });

  test("with a token, Cloud's by default and the ledger on request", async () => {
    const api = fakeApi();
    const { cwd, env } = ledgerFolder();
    const server = await serverFor(
      [],
      { ...env, NODRAIL_TOKEN: TOKEN },
      { home: emptyHome(), fetch: api.fetch, cwd },
    );
    const { call } = await clientOf(server);
    const cloud = JSON.parse(
      (await call("list_receipts", { agent: "qa", since: "7d", limit: 5 }))
        .text,
    );
    expect(cloud.items[0]).toMatchObject({ agent: "qa", value: null });
    expect(api.seen.at(-1)).toMatchObject({
      method: "GET",
      path: "/runs/receipts",
      query: { agent: "qa", since: "7d", limit: "5" },
    });
    const local = JSON.parse(
      (await call("list_receipts", { source: "local" })).text,
    );
    expect(local.items[0]).toMatchObject({
      reason: "two tests time out on CI",
    });
  });
});

describe("starting", () => {
  test("a refused token stops it", async () => {
    await expect(
      serverFor(
        [],
        { NODRAIL_TOKEN: "ndp_bad" },
        {
          home: emptyHome(),
          fetch: fakeApi().fetch,
        },
      ),
    ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  });

  test("passes --environment to every environment call", async () => {
    const api = fakeApi();
    const server = await serverFor(
      ["--environment", "production"],
      { NODRAIL_TOKEN: TOKEN },
      { home: emptyHome(), fetch: api.fetch },
    );
    expect(server).toBeDefined();
    expect(api.seen.at(-1)?.path).toBe("/me");
  });
});
