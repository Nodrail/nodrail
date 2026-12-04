import { spawnSync } from "node:child_process";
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
import { runHook } from "../src/run-hook.ts";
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

/** Local project-scoped dispatch leases require a real Git clone. */
function gitHome() {
  const root = home();
  const initialized = spawnSync("git", ["init", "--quiet"], { cwd: root });
  if (initialized.status !== 0)
    throw new Error("could not initialize Git test repo");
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
  test("a grouped project limit counts synchronous Agent dispatches by a validated reported scalar", () => {
    const cwd = gitHome();
    const compiled = compilePolicies([
      {
        name: "rules.yaml",
        text: `- required_engine_version: 6
- contracts:
    shapes:
      work-brief:
        properties:
          customer_ref: { type: string, max: 80, report: true }
    agents:
      worker: { brief: work-brief }
- run_limit: One active task per customer
  id: one-per-customer
  max_active_runs: 1
  across: project
  group_by: { brief: customer_ref, missing: deny }
`,
      },
    ]);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
    const place = {
      document: compiled.document,
      connected: false,
      env: { HOME: cwd },
      now: new Date("2026-01-01T00:00:00Z"),
    };
    const dispatch = (
      session_id: string,
      tool_use_id: string,
      customer_ref: string,
    ) =>
      call(cwd, {
        session_id,
        tool_use_id,
        tool_name: "Agent",
        tool_input: {
          subagent_type: "worker",
          prompt: `Work on this.\n\n\`\`\`nodrail-brief\ncustomer_ref: ${customer_ref}\n\`\`\``,
        },
      });
    expect(
      runLimitGate(call(cwd, { tool_name: "spawn_agent" }), {
        ...place,
        host: "codex",
      }).refusal,
    ).toContain("cannot enforce grouped dispatches on codex");
    expect(runLimitGate(call(cwd), place)).toEqual({});
    expect(
      runLimitGate(dispatch("s1", "call-1", "acme"), place).refusal,
    ).toBeUndefined();
    const full = runLimitGate(dispatch("s2", "call-2", "acme"), place);
    expect(full.refusal).toContain("1 of 1 synchronous agent dispatches");
    expect(
      runLimitGate(dispatch("s3", "call-3", "other"), place).refusal,
    ).toBeUndefined();
    runHook(
      JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: "s1",
        tool_name: "Agent",
        tool_use_id: "call-1",
        cwd,
      }),
      { document: compiled.document, now: place.now, unmatched: "allow" },
      place.env,
    );
    expect(
      runLimitGate(dispatch("s2", "call-2", "acme"), place).refusal,
    ).toBeUndefined();
  });

  test("an unresolved dispatch stays counted after the safety horizon until SessionEnd", () => {
    const cwd = gitHome();
    const compiled = compilePolicies([
      {
        name: "rules.yaml",
        text: `- required_engine_version: 6
- contracts:
    shapes:
      work-brief:
        properties:
          customer_ref: { type: string, max: 80, report: true }
    agents:
      worker: { brief: work-brief }
- run_limit: One active task per customer
  id: one-per-customer
  max_active_runs: 1
  across: project
  group_by: { brief: customer_ref, missing: deny }
`,
      },
    ]);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
    const place = {
      document: compiled.document,
      connected: false,
      env: { HOME: cwd },
      now: new Date("2026-01-01T00:00:00Z"),
    };
    const dispatch = (session_id: string, tool_use_id: string) =>
      call(cwd, {
        session_id,
        tool_use_id,
        tool_name: "Agent",
        tool_input: {
          subagent_type: "worker",
          prompt: `\`\`\`nodrail-brief\ncustomer_ref: acme\n\`\`\``,
        },
      });
    expect(
      runLimitGate(dispatch("s1", "call-1"), place).refusal,
    ).toBeUndefined();
    const afterHorizon = runLimitGate(dispatch("s2", "call-2"), {
      ...place,
      now: new Date("2026-01-01T00:11:00Z"),
    });
    expect(afterHorizon.refusal).toContain(
      "unresolved synchronous dispatch lease",
    );
    expect(
      runLimitGate(
        JSON.stringify({
          hook_event_name: "SessionEnd",
          session_id: "s1",
          cwd,
        }),
        place,
      ),
    ).toEqual({});
    expect(
      runLimitGate(dispatch("s2", "call-2"), place).refusal,
    ).toBeUndefined();
  });

  test("background dispatches fail closed for a denied limit", () => {
    const cwd = gitHome();
    const compiled = compilePolicies([
      {
        name: "rules.yaml",
        text: `- required_engine_version: 6
- contracts:
    shapes:
      work-brief:
        properties:
          customer_ref: { type: string, max: 80, report: true }
    agents:
      worker: { brief: work-brief }
- run_limit: One active task per customer
  id: one-per-customer
  max_active_runs: 1
  across: project
  group_by: { brief: customer_ref, missing: deny }
`,
      },
    ]);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
    const answer = runLimitGate(
      call(cwd, {
        tool_name: "Agent",
        tool_use_id: "call-1",
        tool_input: {
          subagent_type: "worker",
          run_in_background: true,
          prompt: `\`\`\`nodrail-brief\ncustomer_ref: acme\n\`\`\``,
        },
      }),
      { document: compiled.document, connected: false, env: { HOME: cwd } },
    );
    expect(answer.refusal).toContain("background Agent calls");
  });

  test("missing optional group values skip only that dispatch", () => {
    const cwd = gitHome();
    const compiled = compilePolicies([
      {
        name: "rules.yaml",
        text: `- required_engine_version: 6
- contracts:
    shapes:
      work-brief:
        properties:
          customer_ref: { type: string, max: 80, report: true, optional: true }
    agents:
      worker: { brief: work-brief }
- run_limit: One active task per customer
  id: one-per-customer
  max_active_runs: 1
  across: project
  group_by: { brief: customer_ref, missing: skip }
`,
      },
    ]);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
    const place = {
      document: compiled.document,
      connected: false,
      env: { HOME: cwd },
      now: new Date("2026-01-01T00:00:00Z"),
    };
    const dispatch = (
      session_id: string,
      tool_use_id: string,
      prompt: string,
    ) =>
      call(cwd, {
        session_id,
        tool_use_id,
        tool_name: "Agent",
        tool_input: { subagent_type: "worker", prompt },
      });
    expect(
      runLimitGate(dispatch("s1", "call-1", "```nodrail-brief\n{}\n```"), place)
        .refusal,
    ).toBeUndefined();
    expect(
      runLimitGate(
        dispatch("s2", "call-2", "```nodrail-brief\ncustomer_ref: acme\n```"),
        place,
      ),
    ).toMatchObject({ dispatchClaims: expect.any(Array) });
    expect(
      runLimitGate(
        dispatch("s3", "call-3", "```nodrail-brief\ncustomer_ref: acme\n```"),
        place,
      ).refusal,
    ).toContain("1 of 1");
  });

  test("one dispatch can claim multiple grouped limits atomically", () => {
    const cwd = gitHome();
    const compiled = compilePolicies([
      {
        name: "rules.yaml",
        text: `- required_engine_version: 6
- contracts:
    shapes:
      work-brief:
        properties:
          customer_ref: { type: string, max: 80, report: true }
    agents:
      worker: { brief: work-brief }
- run_limit: First customer dispatches
  id: first
  max_active_runs: 2
  across: project
  group_by: { brief: customer_ref, missing: deny }
- run_limit: Second customer dispatches
  id: second
  max_active_runs: 2
  across: project
  group_by: { brief: customer_ref, missing: deny }
`,
      },
    ]);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
    const place = {
      document: compiled.document,
      connected: false,
      env: { HOME: cwd },
      now: new Date("2026-01-01T00:00:00Z"),
    };
    const dispatch = (session_id: string, tool_use_id: string) =>
      call(cwd, {
        session_id,
        tool_use_id,
        tool_name: "Agent",
        tool_input: {
          subagent_type: "worker",
          prompt: "```nodrail-brief\ncustomer_ref: acme\n```",
        },
      });
    expect(
      runLimitGate(dispatch("s1", "call-1"), place).refusal,
    ).toBeUndefined();
    expect(
      runLimitGate(dispatch("s2", "call-2"), place).refusal,
    ).toBeUndefined();
    expect(runLimitGate(dispatch("s3", "call-3"), place).refusal).toContain(
      "2 of 2",
    );
  });

  test("a repeated PreToolUse cannot release an earlier admission claim", () => {
    const cwd = gitHome();
    const compiled = compilePolicies([
      {
        name: "rules.yaml",
        text: `- required_engine_version: 6
- contracts:
    shapes:
      work-brief:
        properties:
          customer_ref: { type: string, max: 80, report: true }
    agents:
      worker: { brief: work-brief }
- run_limit: One active task per customer
  id: one-per-customer
  max_active_runs: 1
  across: project
  group_by: { brief: customer_ref, missing: deny }
`,
      },
    ]);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
    const place = {
      document: compiled.document,
      connected: false,
      env: { HOME: cwd },
      now: new Date("2026-01-01T00:00:00Z"),
    };
    const acceptedEvent = call(cwd, {
      session_id: "s1",
      tool_use_id: "call-1",
      tool_name: "Agent",
      tool_input: {
        subagent_type: "worker",
        prompt: "```nodrail-brief\ncustomer_ref: acme\n```",
      },
    });
    const denied = runLimitGate(acceptedEvent, place);
    expect(denied.dispatchClaims).toHaveLength(1);
    const refusal = runHook(
      acceptedEvent,
      {
        document: compiled.document,
        now: place.now,
        unmatched: "allow",
        accessRefusal: "Team paused this agent.",
        dispatchClaims: denied.dispatchClaims,
      },
      place.env,
    );
    expect(refusal.stdout).toContain("Team paused this agent.");
    expect(refusal.exitCode).toBe(0);
    const first = runLimitGate(acceptedEvent, place);
    expect(first.dispatchClaims).toHaveLength(1);
    const repeated = runLimitGate(acceptedEvent, place);
    expect(repeated).toEqual({});
    runHook(
      acceptedEvent,
      {
        document: compiled.document,
        now: place.now,
        unmatched: "deny",
        dispatchClaims: repeated.dispatchClaims,
      },
      place.env,
    );
    const competing = call(cwd, {
      session_id: "s2",
      tool_use_id: "call-2",
      tool_name: "Agent",
      tool_input: {
        subagent_type: "worker",
        prompt: "```nodrail-brief\ncustomer_ref: acme\n```",
      },
    });
    expect(runLimitGate(competing, place).refusal).toContain("1 of 1");
    runHook(
      JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: "s2",
        tool_name: "Agent",
        tool_use_id: "call-1",
        cwd,
      }),
      { document: compiled.document, now: place.now, unmatched: "allow" },
      place.env,
    );
    expect(runLimitGate(competing, place).refusal).toContain("1 of 1");
    runHook(
      JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: "s1",
        tool_name: "Agent",
        tool_use_id: "call-1",
        cwd,
      }),
      { document: compiled.document, now: place.now, unmatched: "allow" },
      place.env,
    );
    expect(runLimitGate(competing, place).refusal).toBeUndefined();
  });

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
