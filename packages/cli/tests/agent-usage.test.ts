// The agents' own usage telemetry: apply turns on Claude Code's metrics
// and events for a project that reports to a Nodrail, with a headers
// helper instead of a secret in a file; plan says so, destroy takes out
// exactly what apply set, and content logging is never turned on.
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { STATE_FILE } from "../src/setup/state.ts";
import { codexTools, locked, RESOURCES } from "./support/setup-project.ts";

const ID = "0d7c1b2a-3e4f-4a5b-8c6d-7e8f9a0b1c2d";
const TOKEN = `ndp_0123456789ab_${"r".repeat(43)}`;
const ORIGIN = "https://nodrail.example";

const reporting = (
  extra = "",
  endpoint = `${ORIGIN}/api/v1/otlp/v1/traces?environment=staging`,
) =>
  `id: ${ID}\n${RESOURCES["nodrail.yaml"]}telemetry:\n  traces:\n    endpoint: ${endpoint}\n    bearer: { fromEnv: NODRAIL_REPORT_TOKEN }\n${extra}`;

async function project(manifest = reporting(), runtime = "claude-code") {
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
  return p;
}

const settings = (p: { read(path: string): string }) =>
  JSON.parse(p.read(".claude/settings.json")) as Record<string, any>;

/** Prompts logged in `file`: plan shows `reason`, and apply stops. */
async function promptsRefused(
  p: Awaited<ReturnType<typeof project>>,
  file: string,
  reason: string,
) {
  p.write(file, JSON.stringify({ env: { OTEL_LOG_USER_PROMPTS: "1" } }));
  const plan = await p.run("plan");
  expect(plan.code).toBe(1);
  expect(plan.out).toContain(reason);
  expect((await p.run("apply", "--yes")).code).toBe(1);
}

const WHY = `agent usage telemetry → ${ORIGIN} (metrics, logs; no prompts or tool content)`;

describe("agent usage telemetry", () => {
  test("apply sets Claude Code's exporter and helper; no secret in any file", async () => {
    const p = await project();
    const plan = await p.run("plan");
    expect(plan.code).toBe(0);
    expect(plan.out).toContain(WHY);
    expect((await p.run("apply", "--yes")).code).toBe(0);
    const written = settings(p);
    expect(written.env).toEqual({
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
      OTEL_RESOURCE_ATTRIBUTES: `nodrail.project.id=${ID},nodrail.environment=staging`,
      OTEL_LOG_USER_PROMPTS: "0",
      OTEL_LOG_TOOL_DETAILS: "0",
      OTEL_LOG_TOOL_CONTENT: "0",
      OTEL_LOG_ASSISTANT_RESPONSES: "0",
      OTEL_LOG_RAW_API_BODIES: "0",
    });
    expect(written.otelHeadersHelper).toMatch(
      /otel-headers "\$\{CLAUDE_PROJECT_DIR:-\.\}"$/,
    );
    const state = JSON.parse(p.read(STATE_FILE));
    expect(state.hosts["claude-code"].settings).toMatchObject({
      env: Object.keys(written.env),
      otelHeadersHelper: written.otelHeadersHelper,
    });
    for (const file of [".claude/settings.json", STATE_FILE])
      expect(p.read(file)).not.toContain(TOKEN);
    // A second plan has nothing to change.
    expect((await p.run("plan")).out).not.toContain("~ .claude/settings.json");
  });

  test("the helper prints the header, and only that", async () => {
    const p = await project();
    await p.run("apply", "--yes");
    const printed = await p.run("otel-headers", p.cwd);
    expect(printed.code).toBe(0);
    expect(JSON.parse(printed.out)).toEqual({
      Authorization: `Bearer ${TOKEN}`,
    });
    expect(printed.err).toBe("");
    // The project folder is relative to where it runs, as Claude Code runs it.
    expect(JSON.parse((await p.run("otel-headers", ".")).out)).toEqual({
      Authorization: `Bearer ${TOKEN}`,
    });
  });

  test("the helper finds the project from a folder inside it", async () => {
    const p = await project();
    await p.run("apply", "--yes");
    // Claude Code may run the helper without CLAUDE_PROJECT_DIR, from a
    // folder below the project's root: its "." must still find the project.
    for (const folder of [".claude", "src/deep/inside"]) {
      mkdirSync(join(p.cwd, folder), { recursive: true });
      const printed = await p.runFrom(join(p.cwd, folder), "otel-headers", ".");
      expect(printed.err).toBe("");
      expect(printed.code).toBe(0);
      expect(JSON.parse(printed.out)).toEqual({
        Authorization: `Bearer ${TOKEN}`,
      });
    }
    // A folder in no project still says why.
    const outside = await p.runFrom(p.home, "otel-headers", ".");
    expect(outside.code).toBe(1);
    expect(outside.err).toContain(
      "isn't connected and doesn't report to Nodrail",
    );
  });

  test("the helper says why when there is nothing to send with", async () => {
    const p = await project();
    const before = await p.run("otel-headers", p.cwd);
    expect(before.code).toBe(1);
    expect(before.out).toBe("");
    expect(before.err).toContain(
      "isn't connected and doesn't report to Nodrail",
    );
    await p.run("apply", "--yes");
    p.env.NODRAIL_REPORT_TOKEN = "Bearer something-else";
    const other = await p.run("otel-headers", p.cwd);
    expect(other.code).toBe(1);
    expect(other.err).toContain("isn't a Nodrail personal token");
    delete p.env.NODRAIL_REPORT_TOKEN;
    const unset = await p.run("otel-headers", p.cwd);
    expect(unset.code).toBe(1);
    expect(unset.out).toBe("");
    expect((await p.run("otel-headers")).code).toBe(2);
  });

  test("destroy takes out what apply set; the person's own entries stay", async () => {
    const p = await project();
    await p.run("apply", "--yes");
    const mine = settings(p);
    mine.env.MY_FLAG = "yes";
    p.write(".claude/settings.json", JSON.stringify(mine, null, 2));
    expect((await p.run("destroy", "--yes")).code).toBe(0);
    const left = settings(p);
    expect(left.env).toEqual({ MY_FLAG: "yes" });
    expect(left.otelHeadersHelper).toBeUndefined();
  });

  test("entries the person already had, even the same, stay theirs after destroy", async () => {
    const p = await project();
    p.write(
      ".claude/settings.json",
      JSON.stringify({
        env: { CLAUDE_CODE_ENABLE_TELEMETRY: "1", OTEL_LOG_USER_PROMPTS: "0" },
      }),
    );
    expect((await p.run("apply", "--yes")).code).toBe(0);
    const state = JSON.parse(p.read(STATE_FILE));
    const recorded: string[] = state.hosts["claude-code"].settings.env;
    expect(recorded).not.toContain("CLAUDE_CODE_ENABLE_TELEMETRY");
    expect(recorded).not.toContain("OTEL_LOG_USER_PROMPTS");
    expect(recorded).toContain("OTEL_EXPORTER_OTLP_ENDPOINT");
    // A second apply keeps what is whose.
    expect((await p.run("apply", "--yes")).code).toBe(0);
    expect(
      JSON.parse(p.read(STATE_FILE)).hosts["claude-code"].settings.env,
    ).toEqual(recorded);
    expect((await p.run("destroy", "--yes")).code).toBe(0);
    expect(settings(p).env).toEqual({
      CLAUDE_CODE_ENABLE_TELEMETRY: "1",
      OTEL_LOG_USER_PROMPTS: "0",
    });
  });

  test("turning it off keeps the entries the person already had", async () => {
    const p = await project();
    p.write(
      ".claude/settings.json",
      JSON.stringify({ env: { CLAUDE_CODE_ENABLE_TELEMETRY: "1" } }),
    );
    await p.run("apply", "--yes");
    p.write("nodrail.yaml", reporting("  agent_usage: false\n"));
    expect((await p.run("policy", "lock")).err).toBe("");
    expect((await p.run("apply", "--yes")).code).toBe(0);
    expect(settings(p).env).toEqual({ CLAUDE_CODE_ENABLE_TELEMETRY: "1" });
  });

  test("a helper the person already had, the same as nodrail's, stays after destroy", async () => {
    const p = await project();
    await p.run("apply", "--yes");
    const helper = settings(p).otelHeadersHelper;
    await p.run("destroy", "--yes");
    p.write(
      ".claude/settings.json",
      JSON.stringify({ otelHeadersHelper: helper }),
    );
    await p.run("apply", "--yes");
    expect(
      JSON.parse(p.read(STATE_FILE)).hosts["claude-code"].settings
        .otelHeadersHelper,
    ).toBeNull();
    await p.run("destroy", "--yes");
    expect(settings(p).otelHeadersHelper).toBe(helper);
  });

  test("a helper the person changed stays after destroy", async () => {
    const p = await project();
    await p.run("apply", "--yes");
    const mine = settings(p);
    mine.otelHeadersHelper = "my-own-helper";
    p.write(".claude/settings.json", JSON.stringify(mine, null, 2));
    // Apply won't replace it: it isn't nodrail's any more.
    const plan = await p.run("plan");
    expect(plan.out).toContain(
      'otelHeadersHelper is set to "my-own-helper", not by nodrail',
    );
    await p.run("destroy", "--yes");
    expect(settings(p).otelHeadersHelper).toBe("my-own-helper");
    expect(settings(p).env).toBeUndefined();
  });

  test("content logging the person turned on is a conflict, never overwritten", async () => {
    const p = await project();
    await promptsRefused(
      p,
      ".claude/settings.json",
      "env sets OTEL_LOG_USER_PROMPTS to log prompt or tool content, not by nodrail",
    );
    expect(settings(p).env).toEqual({ OTEL_LOG_USER_PROMPTS: "1" });
  });

  test("content logging on in the person's local settings is a conflict", async () => {
    const p = await project();
    // settings.local.json wins over the project's settings in Claude Code:
    // with nodrail's exporter, the prompts would leave for Nodrail.
    await promptsRefused(
      p,
      ".claude/settings.local.json",
      ".claude/settings.local.json env sets OTEL_LOG_USER_PROMPTS to log prompt or tool content",
    );
    expect(existsSync(join(p.cwd, ".claude/settings.json"))).toBe(false);
    // Off there, or only other entries: nothing in the way.
    p.write(
      ".claude/settings.local.json",
      JSON.stringify({
        env: { OTEL_LOG_USER_PROMPTS: "0", MY_FLAG: "1" },
      }),
    );
    expect((await p.run("apply", "--yes")).code).toBe(0);
  });

  test("account attributes the person turned on are a conflict, here and in local settings", async () => {
    const p = await project();
    p.write(
      ".claude/settings.json",
      JSON.stringify({ env: { OTEL_METRICS_INCLUDE_ACCOUNT_UUID: "true" } }),
    );
    const plan = await p.run("plan");
    expect(plan.code).toBe(1);
    expect(plan.out).toContain(
      "env sets OTEL_METRICS_INCLUDE_ACCOUNT_UUID, not by nodrail",
    );
    p.write(".claude/settings.json", "{}");
    // settings.local.json wins: the account id would leave for Nodrail.
    p.write(
      ".claude/settings.local.json",
      JSON.stringify({ env: { OTEL_METRICS_INCLUDE_REPOSITORY: "true" } }),
    );
    const local = await p.run("plan");
    expect(local.code).toBe(1);
    expect(local.out).toContain(
      ".claude/settings.local.json env sets OTEL_METRICS_INCLUDE_REPOSITORY to send account or install attributes",
    );
    expect((await p.run("apply", "--yes")).code).toBe(1);
    p.write(
      ".claude/settings.local.json",
      JSON.stringify({ env: { OTEL_METRICS_INCLUDE_REPOSITORY: "false" } }),
    );
    expect((await p.run("apply", "--yes")).code).toBe(0);
    expect(settings(p).env.OTEL_METRICS_INCLUDE_ACCOUNT_UUID).toBe("false");
  });

  test("another exporter the person set is a conflict too", async () => {
    const p = await project();
    p.write(
      ".claude/settings.json",
      JSON.stringify({
        env: {
          CLAUDE_CODE_ENABLE_TELEMETRY: "1",
          OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example",
        },
      }),
    );
    expect((await p.run("plan")).out).toContain(
      "env sets OTEL_EXPORTER_OTLP_ENDPOINT, not by nodrail",
    );
  });

  test("turned off in nodrail.yaml: nothing set, and what apply set before goes", async () => {
    const p = await project();
    await p.run("apply", "--yes");
    p.write("nodrail.yaml", reporting("  agent_usage: false\n"));
    expect((await p.run("policy", "lock")).err).toBe("");
    const plan = await p.run("plan");
    expect(plan.out).not.toContain("agent usage telemetry");
    expect((await p.run("apply", "--yes")).code).toBe(0);
    expect(settings(p).env).toBeUndefined();
    expect(settings(p).otelHeadersHelper).toBeUndefined();
  });

  test("traces to anything but a Nodrail: no usage telemetry", async () => {
    const p = await project(reporting("", "http://127.0.0.1:4318/v1/traces"));
    await p.run("apply", "--yes");
    expect(settings(p).env).toBeUndefined();
    expect(settings(p).otelHeadersHelper).toBeUndefined();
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
      "Codex usage telemetry: not set up (its exporter needs a static credential in a file).",
    );
  });
});
