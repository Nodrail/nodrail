// A hook from now, a control plane from before issue keys: it refuses a
// decision (per item) or a step (the request) whose run names an `issue`,
// as INVALID_INPUT, the field unknown to it. The sender tries once more
// without the issue, and then leaves issues out for a day, so no run goes
// unrecorded there; a control plane that knows issues keeps them.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { decisionSink } from "../src/decision-report";
import {
  decisionDestination,
  decisionFolder,
} from "../src/decision-destination";
import { issueMemory, NO_ISSUE_FOR_MS } from "../src/decision-issues";
import { sendDecisionQueue } from "../src/decision-sender";
import { readStatus } from "../src/telemetry";
import { compilePolicies } from "../src/yaml";

const env = {
  NODRAIL_CREDENTIAL: "ndr_000000000000_secret",
  NODRAIL_URL: "http://127.0.0.1:9",
};

const RULES = `- rule: Edit sources
  tool: files
  operation: file.write
  resource: { kind: file, match: any }
  effect: allow
`;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "nodrail-issues-"));
  const file = join(dir, "connect.json");
  writeFileSync(
    file,
    JSON.stringify({
      url: "http://127.0.0.1:9",
      workspace: "acme",
      environment: "development",
      decide: "local",
      credential: { fromEnv: "NODRAIL_CREDENTIAL" },
    }),
  );
  const result = compilePolicies([{ name: "rules.yaml", text: RULES }]);
  if (!result.ok) throw new Error("the test's rules don't compile");
  const folder = decisionFolder(
    dir,
    file,
    decisionDestination(file, env).binding,
  );
  // The sender is run here, not woken.
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "sending"), "1");
  const sink = decisionSink({
    file,
    env,
    host: "claude-code",
    document: result.document,
    self: ["/nonexistent"],
    warn: () => undefined,
    home: dir,
  })!;
  let next = 0;
  const work = () => {
    next += 1;
    sink.step(
      "acme/feat/ENG-7",
      {
        type: "step.started",
        step: `s${next}`,
        agent: "qa",
        at: new Date().toISOString(),
      },
      undefined,
      "ENG-7",
    );
    sink.observe({
      judged: {
        result: { stdout: "", stderr: "", exitCode: 0 },
        action: {
          tool: "files",
          operation: "file.write",
          resource: { kind: "file", id: "src/a.ts" },
          params: {},
        },
        decision: null,
      },
      event: { session_id: "s", tool_use_id: `t${next}` },
      agent: "dev",
      run: "acme/feat/ENG-7",
      issue: { issue: "ENG-7", shared: false },
    });
  };
  return { file, folder, work };
}

type Seen = { path: string; issue: unknown };

/** A control plane; `old` refuses an issue as origin/main before it did. */
function controlPlane(old: boolean) {
  const seen: Seen[] = [];
  const send = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(init.body as string);
    if (path.endsWith("/decisions"))
      return Response.json({
        results: body.decisions.map(
          (item: { idempotency_key: string; run?: { issue?: string } }) => {
            seen.push({ path, issue: item.run?.issue });
            return old && item.run?.issue
              ? { key: item.idempotency_key, error: { code: "INVALID_INPUT" } }
              : { key: item.idempotency_key, action_id: `row-${seen.length}` };
          },
        ),
      });
    if (path.endsWith("/steps")) {
      seen.push({ path, issue: body.run?.issue });
      if (old && body.run?.issue)
        return Response.json(
          { error: { code: "INVALID_INPUT", message: "Unrecognized key" } },
          { status: 422 },
        );
    }
    return Response.json({ recorded: true });
  }) as unknown as typeof fetch;
  return { seen, send };
}

const steps = (seen: Seen[]) => seen.filter((s) => s.path.endsWith("/steps"));
const decisions = (seen: Seen[]) =>
  seen.filter((s) => s.path.endsWith("/decisions"));

describe("issues and a control plane from before them", () => {
  test("refused once, resent without the issue, then left out up front", async () => {
    const { file, folder, work } = setup();
    const plane = controlPlane(true);
    work();
    await sendDecisionQueue(folder, file, env, plane.send);
    // The step is tried with its issue, refused, and sent again without
    // it; the decision after it already goes without.
    expect(steps(plane.seen).map((s) => s.issue)).toEqual(["ENG-7", undefined]);
    expect(decisions(plane.seen).map((s) => s.issue)).toEqual([undefined]);
    expect(readStatus(folder)).toMatchObject({ sent: 2, rejected: 0 });
    expect(existsSync(join(folder, "no-issue.json"))).toBe(true);

    // The next batch leaves it out from the start: nothing refused.
    plane.seen.length = 0;
    work();
    await sendDecisionQueue(folder, file, env, plane.send);
    expect(plane.seen.map((s) => s.issue)).toEqual([undefined, undefined]);
    expect(readStatus(folder)).toMatchObject({ sent: 4, rejected: 0 });
  });

  test("a decision refused for its issue is resent without it too", async () => {
    const { file, folder, work } = setup();
    const plane = controlPlane(true);
    work();
    // Only the decision: its step is already through.
    const batch = readFileSync(join(folder, "spool.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line.includes('"decision"'));
    writeFileSync(join(folder, "spool.jsonl"), `${batch.join("\n")}\n`);
    await sendDecisionQueue(folder, file, env, plane.send);
    expect(decisions(plane.seen).map((s) => s.issue)).toEqual([
      "ENG-7",
      undefined,
    ]);
    expect(readStatus(folder)).toMatchObject({ sent: 1, rejected: 0 });
    expect(existsSync(join(folder, "no-issue.json"))).toBe(true);
  });

  test("a control plane that knows issues keeps them, and nothing is remembered", async () => {
    const { file, folder, work } = setup();
    const plane = controlPlane(false);
    work();
    await sendDecisionQueue(folder, file, env, plane.send);
    expect(plane.seen.map((s) => s.issue)).toEqual(["ENG-7", "ENG-7"]);
    expect(existsSync(join(folder, "no-issue.json"))).toBe(false);
  });

  test("a refusal the issue isn't the cause of stays refused, and isn't remembered", async () => {
    const { file, folder, work } = setup();
    const seen: string[] = [];
    const send = (async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      seen.push(path);
      if (path.endsWith("/steps"))
        return Response.json(
          { error: { code: "INVALID_INPUT" } },
          { status: 422 },
        );
      const body = JSON.parse(init.body as string);
      return Response.json({
        results: body.decisions.map((item: { idempotency_key: string }) => ({
          key: item.idempotency_key,
          error: { code: "INVALID_INPUT" },
        })),
      });
    }) as unknown as typeof fetch;
    work();
    await sendDecisionQueue(folder, file, env, send);
    expect(readStatus(folder)).toMatchObject({ sent: 0, rejected: 2 });
    expect(existsSync(join(folder, "no-issue.json"))).toBe(false);
  });

  test("remembered for a day", () => {
    const folder = mkdtempSync(join(tmpdir(), "nodrail-issue-memory-"));
    let now = 1_000;
    const memory = issueMemory(folder, () => now);
    expect(memory.dropped()).toBe(false);
    memory.drop();
    expect(
      JSON.parse(readFileSync(join(folder, "no-issue.json"), "utf8")),
    ).toEqual({
      until: 1_000 + NO_ISSUE_FOR_MS,
    });
    expect(issueMemory(folder, () => now).dropped()).toBe(true);
    now += NO_ISSUE_FOR_MS;
    expect(issueMemory(folder, () => now).dropped()).toBe(false);
  });
});
