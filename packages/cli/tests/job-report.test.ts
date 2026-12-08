// A connected project's `github-actions` job reports its lifecycle from
// the workflow's own reporting jobs (J3), each with its OIDC token: a
// fake Actions OIDC endpoint issues tokens and a fake control plane
// answers. The job that runs the agent sends nothing. Never the brief or
// the event; never a failed workflow because the control plane can't be
// reached.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { SetupJob } from "@nodrail/sdk/yaml";
import type { Command } from "../src/context.ts";
import { runIdOf } from "../src/jobs/locked.ts";
import {
  exitCodeHint,
  jobReporter,
  startDeadlineMs,
  workflowOutputs,
} from "../src/jobs/report.ts";
import { ACTIONS_ENV, actionsFetch } from "./support/actions-job.ts";
import { fakeIo } from "./support/fake-io.ts";
import { locked, RESOURCES } from "./support/setup-project.ts";

const WORKSPACE = "5b0c6f4e-6f1d-4c1e-9d55-0a4b5f4b8d11";
const LIFECYCLE = "https://nodrail.example/api/v1/runs/lifecycle";

const CONNECTED = `connect:
  url: https://nodrail.example
  workspace: acme
  environment: production
  decide: cloud
  credential: { fromEnv: NODRAIL_CREDENTIAL }
jobs:
  labeled:
    on: [{ github: { issues: [labeled], if: { label.name: agent } } }]
    runs_on: github-actions
    team: release
    host: claude-code
    brief: { template: "Fix {{ event.issue.title }}" }
`;

const IN_WORKFLOW = {
  ...ACTIONS_ENV,
  GITHUB_ACTIONS: "true",
  GITHUB_RUN_ID: "9001",
  GITHUB_RUN_ATTEMPT: "2",
  NODRAIL_WORKSPACE: WORKSPACE,
};

const ok = () => new Response(JSON.stringify({ recorded: true }));

/** A locked, connected project in a workflow, its network the fake. */
async function workflowProject(answers: (Response | Error)[] = [ok()]) {
  const { fetcher, seen } = actionsFetch(answers, {
    token: (n) => `jwt-${n}`,
  });
  const p = await locked(
    {
      ...RESOURCES,
      "nodrail.yaml": `${RESOURCES["nodrail.yaml"]}${CONNECTED}`,
      "event.json": JSON.stringify({
        action: "labeled",
        label: { name: "agent" },
        issue: { title: "Secret plan for {{ x }}" },
      }),
    },
    undefined,
    fetcher,
  );
  const outputs = join(mkdtempSync(join(tmpdir(), "nodrail-out-")), "out");
  writeFileSync(outputs, "");
  Object.assign(p.env, IN_WORKFLOW, { GITHUB_OUTPUT: outputs });
  const posts = () =>
    seen
      .filter((one) => one.url === LIFECYCLE)
      .map((one) => JSON.parse(one.init!.body as string));
  return { p, seen, posts, outputs: () => readFileSync(outputs, "utf8") };
}

const started = (p: Awaited<ReturnType<typeof workflowProject>>["p"]) =>
  p.run(
    "job",
    "report",
    "started",
    "labeled",
    "--event",
    "event.json",
    "--github-event",
    "issues",
  );

describe("nodrail job report", { timeout: 60_000 }, () => {
  test("started names the run as nodrail job run will, sends its start, and tells the jobs after it", async () => {
    const w = await workflowProject();
    const result = await started(w.p);
    expect(result).toMatchObject({ code: 0, err: "" });
    // A job without fields: its run is the GitHub run attempt, in both jobs.
    const run = "job:labeled:github-9001-2";
    expect(w.outputs()).toBe(
      `run=${run}\ntrigger=github\nurl=https://nodrail.example\nenvironment=production\n`,
    );
    const [body] = w.posts();
    expect(body).toEqual({
      workspace: WORKSPACE,
      environment: "production",
      run: { key: run },
      lifecycle: {
        event: "started",
        job: "labeled",
        trigger: "github",
        at: expect.any(String),
        deadline: expect.any(String),
      },
    });
    expect(JSON.stringify(body)).not.toContain("Secret plan");
    // Twice the workflow's 75 minutes (60 for the attempt, 15 to set up),
    // as the agent's job can queue behind the run's last one, and 15 more.
    const { at, deadline } = body.lifecycle;
    expect(Date.parse(deadline) - Date.parse(at)).toBe(165 * 60_000);
    const asked = w.seen.find((one) =>
      one.url.startsWith("https://actions.example/"),
    )!;
    expect(new URL(asked.url).searchParams.get("audience")).toBe(
      `https://nodrail.example/w/${WORKSPACE}`,
    );
    // Each request ends on its own clock.
    expect(asked.init!.signal).toBeInstanceOf(AbortSignal);
  });

  test("an event that starts no trigger reports nothing, and the workflow goes on", async () => {
    const w = await workflowProject();
    w.p.write(
      "event.json",
      JSON.stringify({ action: "labeled", label: { name: "bug" } }),
    );
    const result = await started(w.p);
    expect(result.code).toBe(0);
    expect(result.err).toContain("doesn't start job labeled");
    expect(w.outputs()).toBe("");
    expect(w.posts()).toEqual([]);
  });

  const finished = async (
    env: Record<string, string>,
    answers: (Response | Error)[] = [ok()],
  ) => {
    const w = await workflowProject(answers);
    Object.assign(w.p.env, {
      NODRAIL_RUN: "job:labeled:github-9001-2",
      NODRAIL_JOB_TRIGGER: "github",
      NODRAIL_URL: "https://nodrail.example",
      NODRAIL_ENVIRONMENT: "production",
      ...env,
    });
    return {
      ...w,
      result: await w.p.run("job", "report", "finished", "labeled"),
    };
  };

  test("finished sends GitHub's result for the agent's job, with that job's outcome and exit code as hints", async () => {
    const w = await finished({
      NODRAIL_JOB_RESULT: "failure",
      NODRAIL_JOB_OUTCOME: "timed_out",
      NODRAIL_JOB_EXIT_CODE: "124",
    });
    expect(w.result).toMatchObject({ code: 0, err: "" });
    expect(w.posts()).toEqual([
      {
        workspace: WORKSPACE,
        environment: "production",
        run: { key: "job:labeled:github-9001-2" },
        lifecycle: {
          event: "finished",
          job: "labeled",
          trigger: "github",
          at: expect.any(String),
          result: "failure",
          outcome: "timed_out",
          exit_code: 124,
        },
      },
    ]);
    // A hint that isn't an outcome is left out: the result stands.
    const odd = await finished({
      NODRAIL_JOB_RESULT: "success",
      NODRAIL_JOB_OUTCOME: "great",
      NODRAIL_JOB_EXIT_CODE: "0; rm -rf /",
    });
    expect(odd.posts()[0].lifecycle).not.toHaveProperty("outcome");
    expect(odd.posts()[0].lifecycle).not.toHaveProperty("exit_code");
    // Past the ±1024 the control plane takes, an exit code is left out.
    const far = await finished({
      NODRAIL_JOB_RESULT: "failure",
      NODRAIL_JOB_OUTCOME: "failed",
      NODRAIL_JOB_EXIT_CODE: "5000",
    });
    expect(far.posts()[0].lifecycle).toMatchObject({ outcome: "failed" });
    expect(far.posts()[0].lifecycle).not.toHaveProperty("exit_code");
  });

  test("takes an exit code as the control plane does, within ±1024", () => {
    expect(exitCodeHint("0")).toBe(0);
    expect(exitCodeHint("-1024")).toBe(-1024);
    expect(exitCodeHint("1024")).toBe(1024);
    for (const odd of [undefined, "", "1025", "-1025", "5000", "1.5", "1e3"])
      expect(exitCodeHint(odd)).toBeUndefined();
  });

  test("a start's deadline is twice the workflow's minutes and room, never past 48 hours", () => {
    const of = (timeout_minutes: number, max = 0) =>
      startDeadlineMs({
        ...job,
        timeout_minutes,
        retry: { max },
      } as SetupJob) / 60_000;
    expect(of(60)).toBe(2 * 75 + 15);
    expect(of(300, 2)).toBe(2 * 915 + 15);
    expect(of(1440, 2)).toBe(48 * 60);
  });

  test("a token or a request that fails is tried again with a new token; a refusal is said, not retried", async () => {
    // The first token request fails as the network does.
    let asked = 0;
    const w = await workflowProject([ok()]);
    const fetcher = (async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.startsWith("https://actions.example/")) {
        asked += 1;
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        if (asked === 1) throw new Error("ECONNRESET");
        return new Response(JSON.stringify({ value: `jwt-${asked}` }));
      }
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return asked < 3 ? new Response("", { status: 503 }) : ok();
    }) as unknown as typeof fetch;
    const terminal = fakeIo({
      cwd: w.p.cwd,
      home: w.p.home,
      fetch: fetcher,
      env: {
        ...w.p.env,
        NODRAIL_RUN: "job:labeled:github-9001-2",
        NODRAIL_JOB_TRIGGER: "github",
        NODRAIL_URL: "https://nodrail.example",
        NODRAIL_ENVIRONMENT: "production",
        NODRAIL_JOB_RESULT: "success",
      },
    });
    expect(await terminal.run("job", "report", "finished", "labeled")).toBe(0);
    expect(terminal.stderr()).toBe("");
    expect(asked).toBe(3);

    const refused = await finished({ NODRAIL_JOB_RESULT: "success" }, [
      new Response(JSON.stringify({ error: { code: "runs-not-accepted" } }), {
        status: 403,
      }),
    ]);
    expect(refused.result.code).toBe(0);
    expect(refused.result.err).toContain("runs-not-accepted");
    expect(refused.seen.filter((one) => one.url === LIFECYCLE)).toHaveLength(1);
  });

  test("without a run from the start, or a workspace id, nothing is sent and it exits 0", async () => {
    const none = await finished({
      NODRAIL_RUN: "",
      NODRAIL_JOB_RESULT: "success",
    });
    expect(none.result.code).toBe(0);
    expect(none.posts()).toEqual([]);
    const noWorkspace = await finished({
      NODRAIL_WORKSPACE: "",
      NODRAIL_JOB_RESULT: "success",
    });
    expect(noWorkspace.result.code).toBe(0);
    expect(noWorkspace.result.err).toContain("NODRAIL_WORKSPACE");
    expect(noWorkspace.posts()).toEqual([]);
  });

  test("outside a workflow it refuses", async () => {
    const w = await workflowProject();
    w.p.env.GITHUB_ACTIONS = "";
    expect((await started(w.p)).code).toBe(2);
  });
});

const job = {
  name: "labeled",
  runs_on: "github-actions",
} as unknown as SetupJob;

describe("the job that runs the agent", () => {
  test("sends nothing itself, connected or not: it has no OIDC token", async () => {
    const command = {
      io: { env: IN_WORKFLOW, err: () => undefined },
    } as unknown as Command;
    const setup = {
      connect: {
        url: "https://nodrail.example",
        workspace: "acme",
        environment: "production",
        decide: "cloud" as const,
        enforce: "on" as const,
      },
    };
    expect(
      await jobReporter(command, setup, {
        job,
        run: "job:labeled:x",
        trigger: "github",
        document: [] as never,
      }),
    ).toBeNull();
  });

  test("tells the end's job its outcome and exit code, as hints", () => {
    const file = join(mkdtempSync(join(tmpdir(), "nodrail-out-")), "out");
    writeFileSync(file, "");
    const io = { env: { ...IN_WORKFLOW, GITHUB_OUTPUT: file } } as never;
    workflowOutputs(io, job, { outcome: "timed_out", exit_code: null });
    expect(readFileSync(file, "utf8")).toBe("outcome=timed_out\nexit_code=\n");
  });

  test("an outputs file that can't be written is said, never thrown into the job", () => {
    const said: string[] = [];
    const io = {
      env: {
        ...IN_WORKFLOW,
        GITHUB_OUTPUT: join(tmpdir(), "nodrail-missing-dir", "x", "out"),
      },
      err: (line: string) => said.push(line),
    } as never;
    expect(() =>
      workflowOutputs(io, job, { outcome: "failed", exit_code: 1 }),
    ).not.toThrow();
    expect(said.join("\n")).toMatch(/outputs weren't written/);
  });

  test("names a run without fields by its GitHub run attempt, as the start's job does", () => {
    expect(runIdOf(IN_WORKFLOW)).toBe("github-9001-2");
    expect(runIdOf({ ...IN_WORKFLOW, GITHUB_RUN_ID: "x" })).toMatch(
      /^[0-9a-f-]{36}$/,
    );
    expect(runIdOf({})).toMatch(/^[0-9a-f-]{36}$/);
  });
});
