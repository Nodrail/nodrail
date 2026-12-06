// The agents' own usage telemetry: Claude Code ignores its exporter in a
// repository's settings, so apply sets it in the person's own Claude Code
// user settings, only once they say yes, with a headers helper that finds
// the project from where Claude Code runs. plan says so on its own line,
// destroy takes out exactly what apply set once no project here needs it,
// and content logging is never turned on.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { STATE_FILE } from "../src/setup/state.ts";
import { registryFile } from "../src/setup/user-usage.ts";
import { readRegistry } from "../src/setup/user-settings-store.ts";
import { otelHeaders } from "../src/commands/otel-headers.ts";
import { commandFor } from "../src/context.ts";
import { fakeIo } from "./support/fake-io.ts";
import {
  codexTools,
  locked,
  RESOURCES,
  windows,
} from "./support/setup-project.ts";

const ID = "0d7c1b2a-3e4f-4a5b-8c6d-7e8f9a0b1c2d";
const OTHER_ID = "1e8d2c3b-4f50-4b6c-9d7e-8f90ab1c2d3e";
const TOKEN = `ndp_0123456789ab_${"r".repeat(43)}`;
const ORIGIN = "https://nodrail.example";

const reporting = (
  extra = "",
  endpoint = `${ORIGIN}/api/v1/otlp/v1/traces?environment=staging`,
  id = ID,
) =>
  `id: ${id}\n${RESOURCES["nodrail.yaml"]}telemetry:\n  traces:\n    endpoint: ${endpoint}\n    bearer: { fromEnv: NODRAIL_REPORT_TOKEN }\n${extra}`;

/** A Claude Code config folder of the test's own: never the real one. */
const claudeDir = () => mkdtempSync(join(tmpdir(), "nodrail-claude-"));

async function project(
  manifest = reporting(),
  runtime = "claude-code",
  config = claudeDir(),
) {
  const p = await locked(
    {
      ...RESOURCES,
      "nodrail.yaml": manifest.replace(
        "runtime: claude-code",
        `runtime: ${runtime}`,
      ),
    },
    runtime === "codex" ? codexTools() : undefined,
  );
  p.env.NODRAIL_REPORT_TOKEN = TOKEN;
  p.env.CLAUDE_CONFIG_DIR = config;
  const userFile = join(config, "settings.json");
  return {
    ...p,
    config,
    userFile,
    user: () =>
      JSON.parse(readFileSync(userFile, "utf8")) as Record<string, any>,
    writeUser: (value: unknown, text = JSON.stringify(value, null, 2)) => {
      mkdirSync(config, { recursive: true });
      writeFileSync(userFile, text);
    },
  };
}
type P = Awaited<ReturnType<typeof project>>;

/** A second project on the same machine: the same home and Claude Code. */
async function neighbour(first: P, manifest: string) {
  const p = await project(manifest, "claude-code", first.config);
  return { ...p, home: first.home, run: runIn(p.cwd, first.home, p.env) };
}

/** `nodrail` in `cwd`, with this home, as the shared helper runs. */
const runIn =
  (cwd: string, home: string, env: Record<string, string>) =>
  async (...argv: string[]) => {
    const terminal = fakeIo({ cwd, home, env });
    const code = await terminal.run(...argv);
    return { code, out: terminal.stdout(), err: terminal.stderr() };
  };

/** `nodrail apply` at a terminal, answering in order. */
async function atTerminal(p: P, ...answers: string[]) {
  const terminal = fakeIo({
    cwd: p.cwd,
    home: p.home,
    env: p.env,
    interactive: true,
    answers,
  });
  const code = await terminal.run("apply");
  return {
    code,
    out: terminal.stdout(),
    err: terminal.stderr(),
    asked: terminal.asked.map((each) => each.question),
  };
}

const settings = (p: { read(path: string): string }) =>
  JSON.parse(p.read(".claude/settings.json")) as Record<string, any>;

const QUESTION = `Send this machine's Claude Code usage (cost, tokens, model; no prompts) to ${ORIGIN}? This changes your personal Claude Code settings.`;

const USER_ENV = {
  CLAUDE_CODE_ENABLE_TELEMETRY: "1",
  OTEL_METRICS_EXPORTER: "otlp",
  OTEL_LOGS_EXPORTER: "otlp",
  OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
  OTEL_EXPORTER_OTLP_ENDPOINT: `${ORIGIN}/api/v1/otlp`,
  OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: "delta",
  OTEL_METRICS_INCLUDE_SESSION_ID: "true",
  OTEL_METRICS_INCLUDE_ACCOUNT_UUID: "false",
  OTEL_METRICS_INCLUDE_VERSION: "false",
  OTEL_METRICS_INCLUDE_ENTRYPOINT: "false",
  OTEL_METRICS_INCLUDE_REPOSITORY: "false",
  OTEL_LOG_USER_PROMPTS: "0",
  OTEL_LOG_TOOL_DETAILS: "0",
  OTEL_LOG_TOOL_CONTENT: "0",
  OTEL_LOG_ASSISTANT_RESPONSES: "0",
  OTEL_LOG_RAW_API_BODIES: "0",
};

const HEADER = { Authorization: `Bearer ${TOKEN}` };

describe("agent usage telemetry in the person's user settings", () => {
  test("apply --usage-telemetry sets the exporter and helper there; the project only names itself", async () => {
    const p = await project();
    const plan = await p.run("plan", "--usage-telemetry");
    expect(plan.code).toBe(0);
    expect(plan.out).toContain(
      "Outside this project: your Claude Code user settings",
    );
    expect(plan.out).toContain(
      `+ ${p.userFile}  agent usage telemetry → ${ORIGIN} (metrics, logs; no prompts or tool content); outside this project`,
    );
    const applied = await p.run("apply", "--yes", "--usage-telemetry");
    expect(applied.code, applied.err).toBe(0);
    expect(applied.out).toContain(
      `Claude Code sessions started from now on send their usage to ${ORIGIN}`,
    );
    const user = p.user();
    expect(user.env).toEqual(USER_ENV);
    expect(user.otelHeadersHelper).toMatch(/ otel-headers$/);
    // Claude Code takes what names the project from the project's settings.
    expect(settings(p).env).toEqual({
      OTEL_RESOURCE_ATTRIBUTES: `nodrail.project.id=${ID},nodrail.environment=staging`,
    });
    expect(settings(p).otelHeadersHelper).toBeUndefined();
    for (const text of [
      readFileSync(p.userFile, "utf8"),
      p.read(".claude/settings.json"),
      p.read(STATE_FILE),
      readFileSync(registryFile(p.home), "utf8"),
    ])
      expect(text).not.toContain(TOKEN);
    // Remembered: a second plan neither asks nor changes anything.
    const again = await p.run("plan");
    expect(again.out).toContain(`= ${p.userFile}`);
    expect(again.out).not.toContain("~ .claude/settings.json");
  });

  test("only nodrail's entries change; the file's other keys, layout and mode stay", async () => {
    const p = await project();
    p.writeUser(
      {
        theme: "dark",
        env: { MY_FLAG: "1" },
        permissions: { allow: ["Bash(ls)"] },
      },
      `${JSON.stringify({ theme: "dark", env: { MY_FLAG: "1" }, permissions: { allow: ["Bash(ls)"] } }, null, 4)}\n`,
    );
    if (!windows) chmodSync(p.userFile, 0o640);
    expect((await p.run("apply", "--yes", "--usage-telemetry")).code).toBe(0);
    const text = readFileSync(p.userFile, "utf8");
    expect(text).toMatch(/^\{\n {4}"theme": "dark",/);
    expect(text.endsWith("}\n")).toBe(true);
    if (!windows) expect(statSync(p.userFile).mode & 0o777).toBe(0o640);
    const user = p.user();
    expect(user.theme).toBe("dark");
    expect(user.permissions).toEqual({ allow: ["Bash(ls)"] });
    expect(user.env).toEqual({ MY_FLAG: "1", ...USER_ENV });
    expect((await p.run("destroy", "--yes")).code).toBe(0);
    expect(p.user()).toEqual({
      theme: "dark",
      env: { MY_FLAG: "1" },
      permissions: { allow: ["Bash(ls)"] },
    });
    expect(existsSync(registryFile(p.home))).toBe(false);
  });

  test("at a terminal apply asks once; the answer is remembered", async () => {
    const p = await project();
    const first = await atTerminal(p, "y", "y");
    expect(first.code, first.err).toBe(0);
    expect(first.asked[0]?.trim()).toBe(`${QUESTION} [y/N]`);
    expect(p.user().env).toEqual(USER_ENV);
    // Later applies don't ask again.
    const second = await atTerminal(p, "y");
    expect(
      second.asked.some((each) => each.includes("Claude Code usage")),
    ).toBe(false);
  });

  test("no at the terminal: nothing in the user settings, remembered, and a flag turns it on", async () => {
    const p = await project();
    const said = await atTerminal(p, "n", "y");
    expect(said.code, said.err).toBe(0);
    expect(existsSync(p.userFile)).toBe(false);
    expect(settings(p).env).toBeUndefined();
    const plan = await p.run("plan");
    expect(plan.out).toContain(
      "agent usage telemetry off: you said no; `nodrail apply --usage-telemetry` turns it on",
    );
    expect((await p.run("apply", "--yes", "--usage-telemetry")).code).toBe(0);
    expect(p.user().env).toEqual(USER_ENV);
    // And --no-usage-telemetry takes it out again.
    expect((await p.run("apply", "--yes", "--no-usage-telemetry")).code).toBe(
      0,
    );
    expect(existsSync(p.userFile)).toBe(false);
    expect(settings(p).env).toBeUndefined();
  });

  test("without a terminal or a flag, apply skips it and says so; nothing is remembered", async () => {
    const p = await project();
    const asks = `? ${p.userFile}  apply asks first, at a terminal: send this machine's Claude Code usage to ${ORIGIN}?`;
    expect(await p.run("plan")).toMatchObject({
      code: 0,
      out: expect.stringContaining(asks),
    });
    const json = JSON.parse((await p.run("plan", "--json")).out);
    expect(json.user_settings).toMatchObject({
      path: p.userFile,
      action: "ask",
      answer: null,
      sending: false,
    });
    const applied = await p.run("apply", "--yes");
    expect(applied.code).toBe(0);
    expect(applied.out).toContain(
      "skipped: apply couldn't ask (no terminal, or --yes or --json); pass --usage-telemetry",
    );
    expect(existsSync(p.userFile)).toBe(false);
    expect((await p.run("plan")).out).toContain("apply asks first");
  });

  test("both flags at once is a usage error", async () => {
    const p = await project();
    const both = await p.run(
      "plan",
      "--usage-telemetry",
      "--no-usage-telemetry",
    );
    expect(both.code).toBe(2);
    expect(both.err).toContain(
      "Pass --usage-telemetry or --no-usage-telemetry, not both.",
    );
  });

  test("what an older apply wrote in the project's settings goes", async () => {
    const p = await project();
    await p.run("apply", "--yes");
    // As 0.10 wrote it: the exporter and a per-folder helper in the project.
    const helper = `nodrail otel-headers "\${CLAUDE_PROJECT_DIR:-.}"`;
    const old = settings(p);
    old.env = { ...USER_ENV, MY_FLAG: "1" };
    old.otelHeadersHelper = helper;
    p.write(".claude/settings.json", JSON.stringify(old, null, 2));
    const state = JSON.parse(p.read(STATE_FILE));
    state.hosts["claude-code"].settings.env = Object.keys(USER_ENV);
    state.hosts["claude-code"].settings.otelHeadersHelper = helper;
    p.write(STATE_FILE, JSON.stringify(state, null, 2));
    expect((await p.run("apply", "--yes", "--usage-telemetry")).code).toBe(0);
    expect(settings(p).env).toEqual({
      MY_FLAG: "1",
      OTEL_RESOURCE_ATTRIBUTES: `nodrail.project.id=${ID},nodrail.environment=staging`,
    });
    expect(settings(p).otelHeadersHelper).toBeUndefined();
    expect(p.user().env).toEqual(USER_ENV);
  });

  test("destroy keeps the entries while another project here relies on them", async () => {
    const p = await project();
    expect((await p.run("apply", "--yes", "--usage-telemetry")).code).toBe(0);
    const q = await neighbour(p, reporting("", undefined, OTHER_ID));
    expect((await q.run("apply", "--yes", "--usage-telemetry")).code).toBe(0);
    const first = await p.run("destroy", "--yes");
    expect(first.code, first.err).toBe(0);
    expect(first.out).toContain(
      "kept: another Nodrail project on this machine still sends through it",
    );
    expect(p.user().env).toEqual(USER_ENV);
    // The first project's sessions no longer get a header.
    expect((await p.run("otel-headers")).out).toBe("");
    expect(JSON.parse((await q.run("otel-headers")).out)).toEqual(HEADER);
    const last = await q.run("destroy", "--yes");
    expect(last.code, last.err).toBe(0);
    expect(existsSync(p.userFile)).toBe(false);
    expect(existsSync(registryFile(p.home))).toBe(false);
  });

  test("a second project with another Nodrail: the first one's stays, and plan says why", async () => {
    const p = await project();
    expect((await p.run("apply", "--yes", "--usage-telemetry")).code).toBe(0);
    const q = await neighbour(
      p,
      reporting("", "https://other.example/api/v1/otlp/v1/traces", OTHER_ID),
    );
    const plan = await q.run("plan", "--usage-telemetry");
    expect(plan.code).toBe(0);
    expect(plan.out).toContain(
      `! ${p.userFile}  agent usage telemetry → https://other.example`,
    );
    expect(plan.out).toContain(
      `it already sends Claude Code usage to ${ORIGIN} for another Nodrail project on this machine`,
    );
    expect(plan.out).toContain(
      "left as is, so this project's usage isn't sent",
    );
    expect((await q.run("apply", "--yes", "--usage-telemetry")).code).toBe(0);
    expect(p.user().env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(
      `${ORIGIN}/api/v1/otlp`,
    );
    expect(settings(q).env).toBeUndefined();
    // Its credential never goes to the first project's Nodrail.
    expect((await q.run("otel-headers")).out).toBe("");
    expect(JSON.parse((await p.run("otel-headers")).out)).toEqual(HEADER);
  });

  test("entries the person already had, even the same, stay theirs after destroy", async () => {
    const p = await project();
    p.writeUser({
      env: { CLAUDE_CODE_ENABLE_TELEMETRY: "1", OTEL_LOG_USER_PROMPTS: "0" },
    });
    expect((await p.run("apply", "--yes", "--usage-telemetry")).code).toBe(0);
    // Read as nodrail does: on Windows the file is DPAPI-protected.
    const owned = readRegistry(p.home).files[p.userFile]!.env;
    expect(owned).not.toContain("CLAUDE_CODE_ENABLE_TELEMETRY");
    expect(owned).toContain("OTEL_EXPORTER_OTLP_ENDPOINT");
    expect((await p.run("destroy", "--yes")).code).toBe(0);
    expect(p.user()).toEqual({
      env: { CLAUDE_CODE_ENABLE_TELEMETRY: "1", OTEL_LOG_USER_PROMPTS: "0" },
    });
  });

  test("a helper or exporter of the person's own is never overwritten", async () => {
    const p = await project();
    p.writeUser({ otelHeadersHelper: "my-own-helper" });
    const plan = await p.run("plan", "--usage-telemetry");
    expect(plan.out).toContain(
      'otelHeadersHelper is set to "my-own-helper", not by nodrail: left as is',
    );
    p.writeUser({
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example" },
    });
    expect((await p.run("plan", "--usage-telemetry")).out).toContain(
      "env sets OTEL_EXPORTER_OTLP_ENDPOINT, not by nodrail",
    );
    expect((await p.run("apply", "--yes", "--usage-telemetry")).code).toBe(0);
    expect(p.user()).toEqual({
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example" },
    });
    expect(settings(p).env).toBeUndefined();
    expect((await p.run("otel-headers")).out).toBe("");
  });

  test("content logging the person turned on is never turned off behind their back", async () => {
    const p = await project();
    p.writeUser({ env: { OTEL_LOG_USER_PROMPTS: "1" } });
    expect((await p.run("plan", "--usage-telemetry")).out).toContain(
      "env sets OTEL_LOG_USER_PROMPTS to log prompt or tool content, not by nodrail",
    );
    await p.run("apply", "--yes", "--usage-telemetry");
    expect(p.user()).toEqual({ env: { OTEL_LOG_USER_PROMPTS: "1" } });
  });

  test("content logging or account attributes on in the project's own settings stop apply", async () => {
    const p = await project();
    p.write(
      ".claude/settings.local.json",
      JSON.stringify({ env: { OTEL_LOG_USER_PROMPTS: "1" } }),
    );
    const local = await p.run("plan", "--usage-telemetry");
    expect(local.code).toBe(1);
    expect(local.out).toContain(
      ".claude/settings.local.json env sets OTEL_LOG_USER_PROMPTS to log prompt or tool content",
    );
    p.write(".claude/settings.local.json", "{}");
    p.write(
      ".claude/settings.json",
      JSON.stringify({ env: { OTEL_METRICS_INCLUDE_ACCOUNT_UUID: "true" } }),
    );
    const shared = await p.run("plan", "--usage-telemetry");
    expect(shared.code).toBe(1);
    expect(shared.out).toContain(
      "env sets OTEL_METRICS_INCLUDE_ACCOUNT_UUID, not by nodrail",
    );
    expect((await p.run("apply", "--yes", "--usage-telemetry")).code).toBe(1);
    expect(existsSync(p.userFile)).toBe(false);
    // Without the question answered yes, nothing of it is checked.
    expect((await p.run("plan", "--no-usage-telemetry")).code).toBe(0);
  });

  test("turned off in nodrail.yaml: nothing asked, and what apply set before goes", async () => {
    const p = await project();
    await p.run("apply", "--yes", "--usage-telemetry");
    p.write("nodrail.yaml", reporting("  agent_usage: false\n"));
    expect((await p.run("policy", "lock")).err).toBe("");
    const plan = await p.run("plan");
    expect(plan.out).toContain(
      "agent usage telemetry no longer needed by this project",
    );
    expect((await p.run("apply", "--yes")).code).toBe(0);
    expect(existsSync(p.userFile)).toBe(false);
    expect(settings(p).env).toBeUndefined();
    expect((await p.run("plan")).out).not.toContain("Outside this project");
  });

  test("traces to anything but a Nodrail: no usage telemetry, nothing asked", async () => {
    const p = await project(reporting("", "http://127.0.0.1:4318/v1/traces"));
    const plan = await p.run("plan");
    expect(plan.out).not.toContain("Outside this project");
    await p.run("apply", "--yes", "--usage-telemetry");
    expect(existsSync(p.userFile)).toBe(false);
    expect(settings(p).env).toBeUndefined();
  });

  test("without CLAUDE_CONFIG_DIR the user settings are ~/.claude/settings.json", async () => {
    const p = await project();
    delete p.env.CLAUDE_CONFIG_DIR;
    expect((await p.run("apply", "--yes", "--usage-telemetry")).code).toBe(0);
    const file = join(p.home, ".claude", "settings.json");
    expect(JSON.parse(readFileSync(file, "utf8")).env).toEqual(USER_ENV);
  });

  test("agent_usage alone, without traces, is a valid nodrail.yaml", async () => {
    const p = await project(
      `${RESOURCES["nodrail.yaml"]}telemetry:\n  agent_usage: false\n`,
    );
    const plan = await p.run("plan");
    expect(plan.code).toBe(0);
    await p.run("apply", "--yes");
    expect(existsSync(join(p.cwd, ".nodrail/telemetry.json"))).toBe(false);
  });

  test("Codex: plan says it isn't set up", async () => {
    const p = await project(reporting(), "codex");
    expect((await p.run("plan")).out).toContain(
      "Codex usage telemetry: not set up (Codex reads [otel] only from your own ~/.codex/config.toml, not the project's).",
    );
  });
});

describe("the headers helper", () => {
  test("from any folder of the project, it prints the header, and only that", async () => {
    const p = await project();
    await p.run("apply", "--yes", "--usage-telemetry");
    // Claude Code runs it in the session's folder, without
    // CLAUDE_PROJECT_DIR, which may be below the project's root.
    for (const folder of ["", ".claude", "src/deep/inside"]) {
      mkdirSync(join(p.cwd, folder), { recursive: true });
      const printed = await p.runFrom(join(p.cwd, folder), "otel-headers");
      expect(printed.err).toBe("");
      expect(printed.code).toBe(0);
      expect(JSON.parse(printed.out)).toEqual(HEADER);
    }
    // CLAUDE_PROJECT_DIR, when it is set, names the project.
    const named = await runIn(p.home, p.home, {
      ...p.env,
      CLAUDE_PROJECT_DIR: p.cwd,
    })("otel-headers");
    expect(JSON.parse(named.out)).toEqual(HEADER);
  });

  test("outside a Nodrail project, or one that didn't say yes, it prints nothing", async () => {
    const p = await project();
    await p.run("apply", "--yes", "--usage-telemetry");
    const outside = await p.runFrom(p.home, "otel-headers");
    expect(outside).toEqual({ code: 0, out: "", err: "" });
    const elsewhere = mkdtempSync(join(tmpdir(), "nodrail-elsewhere-"));
    expect((await p.runFrom(elsewhere, "otel-headers")).out).toBe("");
    // A Nodrail project here that answered no.
    const q = await neighbour(p, reporting("", undefined, OTHER_ID));
    await q.run("apply", "--yes", "--no-usage-telemetry");
    expect(await q.run("otel-headers")).toEqual({ code: 0, out: "", err: "" });
  });

  test("in a worktree or second checkout of a project that said yes, it prints the header", async () => {
    const p = await project();
    await p.run("apply", "--yes", "--usage-telemetry");
    // The same project (the same id) checked out again on this machine,
    // applied without being asked about usage again.
    const q = await neighbour(p, reporting());
    const applied = await q.run("apply", "--yes");
    expect(applied.code, applied.err).toBe(0);
    expect(JSON.parse((await q.run("otel-headers")).out)).toEqual(HEADER);
    // Another project there didn't say yes: nothing.
    const r = await neighbour(p, reporting("", undefined, OTHER_ID));
    await r.run("apply", "--yes");
    expect(await r.run("otel-headers")).toEqual({ code: 0, out: "", err: "" });
    // A checkout that said no itself keeps its no.
    const s = await neighbour(p, reporting());
    await s.run("apply", "--yes", "--no-usage-telemetry");
    expect(await s.run("otel-headers")).toEqual({ code: 0, out: "", err: "" });
  });

  test("when the exporter would send elsewhere, it prints nothing", async () => {
    const p = await project();
    await p.run("apply", "--yes", "--usage-telemetry");
    // Claude Code passes the exporter's endpoints to the helper.
    for (const [name, value] of [
      ["OTEL_EXPORTER_OTLP_ENDPOINT", "https://collector.example"],
      ["OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", "https://collector.example/v1/logs"],
    ]) {
      const printed = await runIn(p.cwd, p.home, { ...p.env, [name]: value })(
        "otel-headers",
      );
      expect(printed.out).toBe("");
    }
    const ours = await runIn(p.cwd, p.home, {
      ...p.env,
      OTEL_EXPORTER_OTLP_ENDPOINT: `${ORIGIN}/api/v1/otlp`,
    })("otel-headers");
    expect(JSON.parse(ours.out)).toEqual(HEADER);
    // The person pointed the user settings elsewhere since.
    const user = p.user();
    user.env.OTEL_EXPORTER_OTLP_ENDPOINT = "https://collector.example";
    p.writeUser(user);
    expect((await p.run("otel-headers")).out).toBe("");
  });

  test("with managed settings sending to the project's Nodrail, it prints the header without asking anyone", async () => {
    const p = await project();
    await p.run("apply", "--yes", "--no-usage-telemetry");
    const admin = mkdtempSync(join(tmpdir(), "nodrail-managed-"));
    const helper = async (endpoint: string) => {
      writeFileSync(
        join(admin, "managed-settings.json"),
        JSON.stringify({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint } }),
      );
      const terminal = fakeIo({ cwd: p.cwd, home: p.home, env: p.env });
      await otelHeaders(
        await commandFor(terminal.io, {}, [], "otel-headers"),
        admin,
      );
      return terminal.stdout();
    };
    expect(JSON.parse(await helper(`${ORIGIN}/api/v1/otlp`))).toEqual(HEADER);
    expect(await helper("https://collector.example")).toBe("");
  });

  test("with a folder, it names why there is nothing to send with", async () => {
    const p = await project();
    const before = await p.run("otel-headers", p.cwd);
    expect(before.code).toBe(1);
    expect(before.out).toBe("");
    expect(before.err).toContain(
      "isn't connected and doesn't report to Nodrail",
    );
    await p.run("apply", "--yes", "--usage-telemetry");
    expect(JSON.parse((await p.run("otel-headers", ".")).out)).toEqual(HEADER);
    p.env.NODRAIL_REPORT_TOKEN = "Bearer something-else";
    const other = await p.run("otel-headers", p.cwd);
    expect(other.code).toBe(1);
    expect(other.err).toContain("isn't a Nodrail personal token");
    // Inside a project that relies on it, a credential that doesn't read
    // fails the helper, so Claude Code shows why.
    expect((await p.run("otel-headers")).code).toBe(1);
    expect((await p.run("otel-headers", "a", "b")).code).toBe(2);
  });
});
