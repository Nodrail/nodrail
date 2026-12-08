import { describe, expect, test } from "vitest";
import { activityTable, runsTable } from "../src/format.ts";
import type { ActivityEvent, Run } from "../src/api.ts";

// An agent chooses its resource ids and run keys: this one moves the cursor
// up, erases the line and prints a harmless-looking row over the real one.
const disguised = "acme/x\u001b[1A\u001b[2K\nENG-1  allowed";

describe("text from the server", () => {
  test("a run table shows control characters as text", () => {
    const shown = runsTable([
      {
        id: "r1",
        key: disguised,
        agent_key: "dev",
        status: "running",
        steps: 1,
        actions: 2,
        last_activity_at: "2026-11-12T10:00:00.000Z",
      } as Run,
    ]);
    expect(shown).not.toContain("\u001b");
    expect(shown).toContain("acme/x\\u001b[1A\\u001b[2K\\u000aENG-1");
    expect(shown.split("\n")).toHaveLength(2);
  });

  test("a run table has the keys each run shares", () => {
    const shown = runsTable([
      {
        id: "r1",
        key: "acme/feat/ENG-7-login",
        keys: { issue: "ENG-7" },
        agent_key: "dev",
        status: "idle",
        steps: 0,
        actions: 1,
        waiting: 0,
        held: 0,
        last_activity_at: "2026-11-12T10:00:00.000Z",
      } as Run,
    ]);
    expect(shown.split("\n")[0]).toMatch(/KEY\s+KEYS\s+AGENT/);
    expect(shown.split("\n")[1]).toMatch(/ENG-7-login\s+issue=ENG-7\s+dev/);
  });

  test("a run table has the job a run is, and how its newest attempt stands", () => {
    const run = {
      id: "r1",
      key: "job:fix-issue:ENG-7",
      agent_key: "dev",
      status: "timed_out",
      steps: 0,
      actions: 1,
      last_activity_at: "2026-11-12T10:00:00.000Z",
    } as Run;
    const shown = runsTable([
      {
        ...run,
        job: { name: "fix-issue", outcome: "timed_out" },
      },
      {
        ...run,
        id: "r2",
        status: "running",
        job: { name: "tidy", outcome: null },
      },
      { ...run, id: "r3", key: "acme/feat", status: "idle", job: null },
    ]).split("\n");
    expect(shown[0]).toMatch(/STATUS\s+JOB\s+OUTCOME\s+STEPS/);
    expect(shown[1]).toMatch(/timed_out\s+fix-issue\s+timed_out\s+0/);
    expect(shown[2]).toMatch(/running\s+tidy\s+running\s+0/);
    expect(shown[3]).toMatch(/idle\s+0\s+1/);
  });

  test("an activity table does too", () => {
    const shown = activityTable([
      {
        id: "e1",
        occurred_at: "2026-11-12T10:00:00.000Z",
        label: "Denied",
        action: {
          tool_key: "github",
          operation_key: "issues.delete",
          resource: disguised,
        },
        agent_key: "support-bot",
        actor: { kind: "runtime" },
      } as unknown as ActivityEvent,
    ]);
    expect(shown).not.toContain("\u001b");
    expect(shown.split("\n")).toHaveLength(2);
  });
});
