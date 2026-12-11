import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, onTestFinished, test } from "vitest";
import { runLimitGate } from "../src/hook-run-limit.ts";
import { compilePolicies } from "../src/yaml.ts";

// A run limit's bounded wait (engine level 12): a call that finds the
// limit full is held for at most `wait` seconds while another call holds
// the slot, then let in, or denied naming the holder and when to retry.

const compile = (text: string) =>
  compilePolicies([{ name: "rules.yaml", text }]);

const policy = (wait: string) => {
  const compiled = compile(`- required_engine_version: 12
- run_limit: One heavy suite at a time
  id: heavy
  max_active_runs: 1
  count: calls
  command: { prefix: ./heavy.sh }
${wait}`);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
  return compiled.document;
};

function clone() {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "nodrail-wait-")),
  );
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  if (spawnSync("git", ["init", "--quiet"], { cwd: root }).status !== 0)
    throw new Error("could not initialize Git test repo");
  return root;
}

const call = (cwd: string, session: string, id: string) =>
  JSON.stringify({
    hook_event_name: "PreToolUse",
    session_id: session,
    tool_use_id: id,
    cwd,
    tool_name: "Bash",
    tool_input: { command: "./heavy.sh" },
  });

const place = (cwd: string, document: ReturnType<typeof policy>) => ({
  document,
  connected: false,
  env: { HOME: cwd },
  now: new Date(),
  host: "claude-code",
});

describe("compiling wait", () => {
  test.each([
    ["  wait: 0", "from 1 to 10"],
    ["  wait: 11", "from 1 to 10"],
    ["  wait: 1.5", "from 1 to 10"],
    ["  wait: 5\n  mode: warn", "never holds a call"],
  ])("%s is refused", (fields, said) => {
    const compiled = compile(`- required_engine_version: 12
- run_limit: Heavy
  max_active_runs: 1
  count: calls
  command: { prefix: x }
${fields}`);
    expect(compiled.ok).toBe(false);
    expect(JSON.stringify(compiled)).toContain(said);
  });

  test("it needs engine level 12, and a limit the hook counts", () => {
    const old = compile(`- required_engine_version: 11
- run_limit: Two sessions
  max_active_runs: 2
  per: key.issue
  wait: 5
- contracts:
    keys:
      issue: { from: [env:NODRAIL_ISSUE] }`);
    expect(JSON.stringify(old)).toContain(
      "wait needs required_engine_version: 12",
    );
    const shared = compile(`- required_engine_version: 12
- run_limit: Two runs
  max_active_runs: 2
  across: environment
  wait: 5`);
    expect(JSON.stringify(shared)).toContain(
      "the control plane doesn't hold a call",
    );
  });
});

describe("a call that waits for a slot", () => {
  test("is denied once its wait is up, naming the holder and when to retry", () => {
    const cwd = clone();
    const document = policy("  wait: 1");
    expect(
      runLimitGate(call(cwd, "a", "a1"), place(cwd, document)).refusal,
    ).toBeUndefined();
    const began = Date.now();
    const refused = runLimitGate(call(cwd, "b", "b1"), place(cwd, document));
    const took = Date.now() - began;
    expect(took).toBeGreaterThanOrEqual(1000);
    expect(took).toBeLessThan(3000);
    expect(refused.refusal).toContain("the oldest is session ");
    expect(refused.refusal).toContain(
      "This call waited 1 s for a slot; retry after about 1 s.",
    );
  });

  test("without wait, it is denied at once", () => {
    const cwd = clone();
    const document = policy("");
    runLimitGate(call(cwd, "a", "a1"), place(cwd, document));
    const began = Date.now();
    const refused = runLimitGate(call(cwd, "b", "b1"), place(cwd, document));
    expect(Date.now() - began).toBeLessThan(1000);
    expect(refused.refusal).not.toContain("waited");
  });

  test("goes ahead as soon as another process gives the slot back, within its wait", async () => {
    const cwd = clone();
    const document = policy("  wait: 5");
    expect(
      runLimitGate(call(cwd, "a", "a1"), place(cwd, document)).refusal,
    ).toBeUndefined();
    const store = fileURLToPath(
      new URL("../src/lease-store.ts", import.meta.url),
    );
    const tsx = pathToFileURL(
      createRequire(import.meta.url).resolve("tsx"),
    ).href;
    const script = join(cwd, "release.mts");
    writeFileSync(
      script,
      `import { releaseLeases } from ${JSON.stringify(pathToFileURL(store).href)};
await new Promise((done) => setTimeout(done, 1500));
releaseLeases(${JSON.stringify(join(cwd, ".git", "nodrail"))}, { session: "a", call: "a1" });
`,
    );
    const child = spawn(process.execPath, ["--import", tsx, script], {
      stdio: "ignore",
    });
    const exited = new Promise((done) => child.on("close", done));
    // Let the child start before this thread blocks in the wait.
    await new Promise((done) => setTimeout(done, 200));
    const began = Date.now();
    const answer = runLimitGate(call(cwd, "b", "b1"), place(cwd, document));
    const took = Date.now() - began;
    await exited;
    expect(answer.refusal).toBeUndefined();
    expect(took).toBeGreaterThan(500);
    expect(took).toBeLessThan(5000);
  }, 30_000);
});
