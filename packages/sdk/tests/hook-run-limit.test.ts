import {
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import {
  runLimitGate,
  withRunLimits,
  withWarning,
} from "../src/hook-run-limit.ts";
import { record } from "../src/ledger.ts";
import { compilePolicies } from "../src/yaml.ts";

// A hook's run limits without a control plane, asked directly.

const document = (fields = "") => {
  const compiled = compilePolicies([
    {
      name: "rules.yaml",
      text: `- required_engine_version: 6
- run_limit: Solo
  id: solo
  max_active_runs: 1
  across: issue
${fields}`,
    },
  ]);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
  return compiled.document;
};

/** A folder outside git, whose Nodrail directory is under its own HOME. */
function home() {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "nodrail-limit-")),
  );
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const call = (cwd: string, fields: Record<string, unknown> = {}) =>
  JSON.stringify({
    hook_event_name: "PreToolUse",
    session_id: "s1",
    cwd,
    tool_name: "Bash",
    tool_input: { command: "ls" },
    ...fields,
  });

describe("run limits at a hook without a control plane", () => {
  test("say nothing when connected, without limits, or for an event that isn't a sign of life", () => {
    const cwd = home();
    const env = { HOME: cwd, NODRAIL_ISSUE: "ENG-1" };
    expect(
      runLimitGate(call(cwd), { document: document(), connected: true, env }),
    ).toEqual({});
    const plain = compilePolicies([
      { name: "r.yaml", text: "- required_engine_version: 6\n" },
    ]);
    if (!plain.ok) throw new Error("expected a document");
    expect(
      runLimitGate(call(cwd), {
        document: plain.document,
        connected: false,
        env,
      }),
    ).toEqual({});
    expect(
      runLimitGate(call(cwd, { hook_event_name: "PostToolUse" }), {
        document: document(),
        connected: false,
        env,
      }),
    ).toEqual({});
    expect(
      runLimitGate("not json", { document: document(), connected: false, env }),
    ).toEqual({});
  });

  test("a run named by a session id is never shown to another session", () => {
    const cwd = home();
    const place = {
      document: document(),
      connected: false,
      env: { HOME: cwd, NODRAIL_ISSUE: "ENG-1" },
    };
    expect(runLimitGate(call(cwd), place)).toEqual({});
    const refused = runLimitGate(call(cwd, { session_id: "s2" }), place);
    expect(refused.refusal).toContain(
      "already has 1 of 1 live session: another run was last active",
    );
    expect(refused.refusal).not.toContain("s1");
    expect(refused.denial).toEqual({
      kind: "run_limit",
      id: "solo",
      active: 1,
      max: 1,
    });
  });

  test("a call with no session can't be counted: denied, or warned of", () => {
    const cwd = home();
    const env = { HOME: cwd, NODRAIL_ISSUE: "ENG-1", NODRAIL_RUN: "r" };
    const unnamed = call(cwd, { session_id: "" });
    expect(
      runLimitGate(unnamed, { document: document(), connected: false, env }),
    ).toMatchObject({
      refusal:
        "Nodrail: run limit solo counts sessions per issue, and this call's run can't be told (it has no session id), so this call is blocked.",
    });
    expect(
      runLimitGate(unnamed, {
        document: document("  mode: warn\n"),
        connected: false,
        env,
      }),
    ).toEqual({
      warning:
        "Nodrail: warning: run limit solo can't count this call: this call's run can't be told (it has no session id).",
    });
  });

  test("a lease that can't be kept blocks the call, saying why", () => {
    const cwd = home();
    // The Nodrail directory is a file: no lease can be written under it.
    const file = join(cwd, "not-a-folder");
    writeFileSync(file, "");
    const answer = runLimitGate(call(cwd), {
      document: document(),
      connected: false,
      env: { HOME: file, NODRAIL_ISSUE: "ENG-1" },
    });
    expect(answer.refusal).toMatch(
      /^Nodrail: run limit solo counts sessions per issue, and the issue's lease couldn't be kept \(.+\), so this call is blocked\.$/,
    );
  });

  test("a holder whose ledger can't be read still holds the issue", () => {
    const cwd = home();
    const ledger = join(cwd, "runs");
    const env = {
      HOME: cwd,
      NODRAIL_ISSUE: "ENG-1",
      NODRAIL_LEDGER: ledger,
      NODRAIL_RUN: "acme/app/one",
    };
    const place = { document: document(), connected: false, env };
    expect(runLimitGate(call(cwd), place)).toEqual({});
    record(ledger, "acme/app/one", {
      type: "run.resumed",
      at: new Date().toISOString(),
      by: "person",
    });
    // A broken ledger line makes the holder's history unreadable.
    const [file] = readdirSync(ledger).filter((name) =>
      name.startsWith("acme-app-one"),
    );
    writeFileSync(join(ledger, file!), "{broken\n");
    expect(
      runLimitGate(call(cwd, { session_id: "s2" }), {
        ...place,
        env: { ...env, NODRAIL_RUN: "acme/app/two" },
      }).refusal,
    ).toContain("run acme/app/one");
  });

  test("SessionEnd without a session, or with nothing held, changes nothing", () => {
    const cwd = home();
    const place = {
      document: document(),
      connected: false,
      env: { HOME: cwd, NODRAIL_ISSUE: "ENG-1" },
    };
    for (const session_id of ["", "s9"])
      expect(
        runLimitGate(
          call(cwd, { hook_event_name: "SessionEnd", session_id }),
          place,
        ),
      ).toEqual({});
  });

  test("the access check's warning and the limits' are said together; a refusal wins", () => {
    expect(withRunLimits({ accessWarning: "one" }, { warning: "two" })).toEqual(
      { accessWarning: "one\ntwo" },
    );
    expect(withRunLimits({}, {})).toEqual({});
    expect(withRunLimits({ accessWarning: "one" }, { refusal: "no" })).toEqual({
      accessWarning: "one",
      accessRefusal: "no",
    });
    const result = { stdout: "", stderr: "x\n", exitCode: 0 };
    expect(withWarning(result, undefined)).toBe(result);
    expect(withWarning(result, "careful").stderr).toBe("x\ncareful\n");
  });
});
