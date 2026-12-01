// The access check names the call's run so the control plane can say it is
// stopped. A run key that can't be computed is not "no run": asked without
// it, a stopped run's calls would go ahead, so the call is blocked instead.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { accessChecks } from "../src/hook-access.ts";
import type { HookConnection } from "../src/hook-connection.ts";
import * as runKeys from "../src/run-key.ts";

vi.mock("../src/run-key.ts", { spy: true });

const cloud = {
  decide: "cloud",
  enforce: "on",
  url: "https://nodrail.example",
  lock: "../nodrail.lock.yaml",
  workspace: "test",
  environment: "dev",
  policy_digest: "a".repeat(64),
  workspace_revision: "b".repeat(64),
} satisfies HookConnection;

function check(send: typeof fetch) {
  return accessChecks(
    {
      url: cloud.url,
      token: "fixture",
      workspaceRevision: cloud.workspace_revision,
      fetch: send,
    },
    cloud,
    "entry",
  );
}

const stdin = JSON.stringify({ cwd: "/work", session_id: "s-1" });

describe("the call's run in the access check", () => {
  test("a run key git can't compute blocks the call, and nothing is asked", async () => {
    vi.mocked(runKeys.runKey).mockImplementationOnce(() => {
      throw new Error("git didn't answer within 5 s");
    });
    const send = vi.fn<typeof fetch>();
    expect(await check(send)(stdin)).toEqual({
      accessRefusal:
        "Nodrail: the run for this call couldn't be named (git didn't answer within 5 s), so whether it is stopped is unknown and this call is blocked.",
    });
    expect(send).not.toHaveBeenCalled();
  });

  test("no run is asked without one, and a run is asked by its key", async () => {
    const asked: (string | null)[] = [];
    const send: typeof fetch = async (url, init) => {
      asked.push(new URL(new Request(url, init).url).searchParams.get("run"));
      return Response.json({
        agent: "worker",
        paused: false,
        workspace: cloud.workspace,
        environment: cloud.environment,
        project_id: null,
      });
    };
    vi.mocked(runKeys.runKey).mockImplementationOnce(() => null);
    expect(await check(send)(stdin)).toEqual({ caller: "worker" });
    vi.mocked(runKeys.runKey).mockImplementationOnce(() => "acme/feature");
    expect(await check(send)(stdin)).toEqual({ caller: "worker" });
    expect(asked).toEqual([null, "acme/feature"]);
  });

  test("the run's issue key goes along, so the control plane counts by issue", async () => {
    const asked: (string | null)[] = [];
    const send: typeof fetch = async (url, init) => {
      asked.push(new URL(new Request(url, init).url).searchParams.get("issue"));
      return Response.json({
        agent: "worker",
        paused: false,
        workspace: cloud.workspace,
        environment: cloud.environment,
        project_id: null,
      });
    };
    const ledger = mkdtempSync(join(tmpdir(), "nodrail-access-issue-"));
    const ask = (env: Record<string, string>, issues = {}) =>
      accessChecks(
        {
          url: cloud.url,
          token: "fixture",
          workspaceRevision: cloud.workspace_revision,
          fetch: send,
        },
        cloud,
        "entry",
        { env: { NODRAIL_LEDGER: ledger, ...env }, issues },
      )(stdin);
    vi.mocked(runKeys.runKey).mockImplementation(() => "acme/feature");
    try {
      await ask({ NODRAIL_ISSUE: "ENG-5" });
      await ask({ NODRAIL_ISSUE: "not an issue" });
      // Read from the branch: the control plane has the run's raw key, which
      // names the branch, so it is told the issue whatever the pattern.
      vi.mocked(runKeys.issueKey).mockImplementation(() => ({
        issue: "ENG-6",
        source: "branch",
      }));
      await ask({});
      await ask({}, { issuePattern: "[A-Z]+-\\d+" });
      // Off: nothing, even declared.
      await ask({ NODRAIL_ISSUE: "ENG-5" }, { issuesOff: true });
    } finally {
      vi.mocked(runKeys.runKey).mockRestore();
      vi.mocked(runKeys.issueKey).mockRestore();
    }
    expect(asked).toEqual(["ENG-5", null, "ENG-6", "ENG-6", null]);
  });
});
