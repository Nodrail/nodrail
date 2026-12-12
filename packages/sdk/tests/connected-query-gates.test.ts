// A gate on a saved query in a connected project: the control plane's count
// decides it. This machine's ledger never adds to it or stands in for it, so
// with no count the gate holds and says why; and the question names only the
// pinned requirement and the run's key, never the call.
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { hookCommand } from "../src/hook-command.ts";
import { record } from "../src/ledger.ts";
import { GATE_QUERY_FEATURE } from "../src/protocol.ts";
import { compilePolicies } from "../src/yaml.ts";
import { homeAt } from "./run-cli.ts";
import { hookAnswer } from "./support/hook-answers.ts";
import {
  HOOK_DESTINATION,
  writeHookConnection,
} from "./support/hook-connection.ts";

const RULES = `- required_engine_version: 10
- contracts:
    keys:
      issue: { from: [env:ISSUE], share: cloud }
- queries:
    shipped: { agent: reviewer, where: { verdict: ship }, since: 7d }
- rule: Commands
  tool: shell
  operation: command.run
  resource: { kind: command, match: any }
  effect: allow
- gate: Shipped before a push
  id: shipped-push
  command: { prefix: git push }
  requires:
    - { query: shipped, per: key.issue }
`;
/** A run limit that goes ahead unanswered, beside the same gate. */
const UNREACHABLE = `${RULES.replace("version: 10", "version: 11")}- run_limit: Two runs
  id: two-runs
  max_active_runs: 2
  across: environment
  unreachable: allow
`;

const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const remove of cleanup.splice(0).reverse()) remove();
});

const counted = (count: number) => () => Response.json({ values: { count } });
const apiError = (status: number, code: string, message?: string) => () =>
  Response.json(
    { error: { code, request_id: "r", ...(message ? { message } : {}) } },
    { status },
  );
const refused = () => {
  throw new TypeError("fetch failed", {
    cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }),
  });
};

/** A connected project whose control plane answers counts with `count`. */
function setup(
  count: (url: URL) => Response,
  {
    policy = RULES,
    enforce = "on" as "on" | "watch",
    issue = "ENG-1" as string | null,
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "nodrail-connected-query-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  cleanup.push(homeAt(root));
  const digest = createHash("sha256").update(policy).digest("hex");
  const asked: URL[] = [];
  const sent: string[] = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    sent.push(`${url}${JSON.stringify(init?.body ?? "")}`);
    if (url.pathname.endsWith("/runtime/policy"))
      return Response.json({ source: { text: policy, digest } });
    if (url.pathname.endsWith("/runtime/access"))
      return Response.json({
        agent: "main",
        paused: false,
        workspace: "example",
        environment: "dev",
        project_id: null,
      });
    if (!url.pathname.endsWith("/runtime/queries/status"))
      throw new Error(`Unexpected request: ${url.pathname}`);
    asked.push(url);
    return count(url);
  });
  const file = writeHookConnection(root, policy, enforce);
  const rules = join(root, "rules.yaml");
  writeFileSync(rules, policy);
  writeFileSync(join(root, "detached-sender.test.mjs"), "");
  const compiled = compilePolicies([{ name: "rules.yaml", text: policy }]);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
  const ledger = join(root, "runs");
  let calls = 0;
  const run = async (command: string) => {
    calls += 1;
    let stdout = "";
    await hookCommand(
      { values: { connect: file }, now: new Date(), paths: [rules] },
      {
        env: {
          NODRAIL_LEDGER: ledger,
          NODRAIL_RUN: "this-run",
          HOST_TOKEN: "test-token",
          NODRAIL_URL: HOOK_DESTINATION.url,
          ...(issue ? { ISSUE: issue } : {}),
        },
        self: [join(root, "detached-sender.test.mjs")],
        readStdin: async () =>
          JSON.stringify({
            tool_name: "Bash",
            tool_input: { command },
            session_id: "s1",
            tool_use_id: `t${calls}`,
            cwd: root,
            hook_event_name: "PreToolUse",
          }),
        write: (text) => {
          stdout += text;
        },
        writeError: () => {},
      },
      async () => ({ document: compiled.document, policyDigest: digest }),
    );
    const answer = stdout ? hookAnswer(stdout) : null;
    return {
      denied: answer?.permissionDecision === "deny",
      reason: answer?.permissionDecisionReason ?? "",
    };
  };
  return { run, asked, sent, ledger, digest };
}

/** The reviewer's ship for ENG-1, in this machine's ledger only. */
function shippedHere(ledger: string) {
  const at = new Date(Date.now() - 60_000).toISOString();
  const step = { step: "r1", agent: "reviewer", at };
  record(ledger, "earlier", {
    type: "run.key",
    at,
    name: "issue",
    value: "ENG-1",
    source: "env:ISSUE",
  });
  record(ledger, "earlier", { type: "step.started", ...step });
  record(ledger, "earlier", {
    type: "step.finished",
    ...step,
    verdict: "ship",
    findings: [],
    usage: {},
  });
}

describe("the control plane's count decides", () => {
  test("met by steps of other machines, from the run's first call", async () => {
    const { run, asked, digest } = setup(counted(1));
    expect(await run("git push origin main")).toEqual({
      denied: false,
      reason: "",
    });
    expect(asked).toHaveLength(1);
    expect(Object.fromEntries(asked[0]!.searchParams)).toEqual({
      policy_digest: digest,
      workspace_revision: "a".repeat(64),
      gate: "shipped-push",
      requirement: "0",
      value: "ENG-1",
    });
  });

  test("unmet at zero, whatever this machine's ledger holds", async () => {
    const { run, ledger } = setup(counted(0));
    shippedHere(ledger);
    const { denied, reason } = await run("git push");
    expect(denied).toBe(true);
    expect(reason).toContain("shipped for issue ENG-1 has count 0");
    expect(reason).toContain("a few seconds to reach the control plane");
    expect(reason).toContain("--key issue=ENG-1 --source cloud");
  });

  test("asked again for each call: no answer is kept", async () => {
    let count = 1;
    const { run, asked } = setup(() => counted(count)());
    expect((await run("git push")).denied).toBe(false);
    count = 0;
    expect((await run("git push")).denied).toBe(true);
    expect(asked).toHaveLength(2);
  });

  test("asked only for a call the gate covers, in a chain of commands too", async () => {
    const { run, asked } = setup(counted(0));
    expect((await run("git status")).denied).toBe(false);
    expect(asked).toHaveLength(0);
    expect((await run("git add . && git push")).denied).toBe(true);
    expect(asked).toHaveLength(1);
  });

  test("nothing of the command is sent with the question", async () => {
    const { run, asked } = setup(counted(1));
    await run("git push https://example.test/private-words main");
    expect(asked).toHaveLength(1);
    expect(String(asked[0])).not.toMatch(/git|private-words|example\.test/);
  });

  test("a run with no value of the key is unmet, and nothing is asked", async () => {
    const { run, asked } = setup(counted(9), { issue: null });
    const { denied, reason } = await run("git push");
    expect(denied).toBe(true);
    expect(reason).toContain("this run has no issue");
    expect(asked).toHaveLength(0);
  });
});

describe("with no count the gate holds, and says why", () => {
  test.each([
    ["no connection", refused, "didn't answer (no connection)"],
    [
      "a server error",
      () => new Response("down", { status: 503 }),
      "didn't answer (HTTP 503)",
    ],
    [
      "a server without the feature",
      () => new Response("<html>not found</html>", { status: 404 }),
      `it doesn't list ${GATE_QUERY_FEATURE}`,
    ],
    [
      "a requirement it doesn't have",
      apiError(404, "NOT_FOUND"),
      "no such requirement for this project's locked policy",
    ],
    [
      "a refused credential",
      apiError(401, "UNAUTHENTICATED"),
      "refused this machine's credential",
    ],
    [
      "its own words",
      apiError(409, "RULE_CHANGED", "Another project owns it."),
      "Another project owns it.",
    ],
    [
      "too many steps",
      () => Response.json({ values: null, problem: "too_many_steps" }),
      "matches more steps than the control plane counts",
    ],
    [
      "a count out of time",
      () => Response.json({ values: null, problem: "timeout" }),
      "couldn't count it in time",
    ],
    [
      "a problem it doesn't know",
      () => Response.json({ values: null, problem: "new" }),
      "the control plane couldn't count it",
    ],
    [
      "an answer of another shape",
      () => Response.json({ count: 5 }),
      "answer couldn't be read",
    ],
  ])("%s", async (_name, answer, words) => {
    const { run, ledger } = setup(answer);
    // Met here, so a fallback to this machine's ledger would let it through.
    shippedHere(ledger);
    const { denied, reason } = await run("git push");
    expect(denied).toBe(true);
    expect(reason).toContain("shipped can't be read");
    expect(reason).toContain(words);
  });

  test("an answer without the measure is no count", async () => {
    const { run } = setup(() => Response.json({ values: {} }));
    expect((await run("git push")).denied).toBe(true);
  });

  test("an entry marked unreachable: allow doesn't open it", async () => {
    const { run, ledger } = setup(refused, { policy: UNREACHABLE });
    shippedHere(ledger);
    expect((await run("git push")).reason).toContain("shipped can't be read");
  });

  test("in audit mode the call goes ahead", async () => {
    const { run, asked } = setup(refused, { enforce: "watch" });
    expect((await run("git push")).denied).toBe(false);
    expect(asked).toHaveLength(1);
  });
});
