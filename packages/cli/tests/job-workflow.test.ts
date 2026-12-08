// The workflow `nodrail apply` writes for a `runs_on: github-actions` job:
// one file per job, owned like any setup file (plan, apply, status,
// destroy); the job's triggers as GitHub's own `on:` and job filter; no
// event text in any `run:` script; the token's permissions only as the job
// declares; actions pinned by commit, as this repository pins them. The
// snapshots in fixtures/job-workflows are what workflow-audit runs zizmor on.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import { jobsField, type ProjectSetup, type SetupJob } from "@nodrail/sdk/yaml";
import { EVIDENCE_FILE } from "../src/setup/accountable.ts";
import { findOnPath } from "../src/setup/plan.ts";
import { withheldTokenNotes } from "../src/jobs/token-notes.ts";
import {
  gatesOf,
  HOST_PACKAGES,
  jobWorkflow,
  WORKFLOW_ACTIONS,
} from "../src/jobs/workflow.ts";
import { VERSION } from "../src/version.ts";
import { locked, RESOURCES } from "./support/setup-project.ts";

const FIXTURES = fileURLToPath(
  new URL("./fixtures/job-workflows/", import.meta.url),
);
const REPO = fileURLToPath(new URL("../../../", import.meta.url));

const BASE = {
  agent: "lead",
  host: "claude-code",
  runs_on: "github-actions",
  brief: { template: "Work on {{ event.issue.title }}" },
  secrets: ["ANTHROPIC_API_KEY"],
};

/** One job of each trigger, and the declarations around it. */
const JOBS = {
  "on-issue": {
    ...BASE,
    on: [{ github: { issues: ["labeled"], if: { "label.name": "agent" } } }],
    brief: {
      template: "Fix {{ event.issue.title }}\n\n{{ event.issue.body }}",
      fields: { issue: "{{ event.issue.number }}" },
    },
    github: { permissions: { contents: "write", "pull-requests": "write" } },
    retry: { max: 1, on: ["failed"] },
  },
  "on-comment": {
    ...BASE,
    on: [
      {
        github: {
          issue_comment: ["created"],
          if: {
            "comment.author_association": ["OWNER", "MEMBER", "COLLABORATOR"],
          },
        },
      },
    ],
    brief: {
      template: "Answer {{ event.comment.body }}",
      fields: { issue: "GH-{{ event.issue.number }}" },
    },
    github: { permissions: { issues: "write" } },
  },
  "on-pull-request": {
    ...BASE,
    on: [{ github: { pull_request: ["opened", "synchronize"] } }],
    brief: { template: "Review {{ event.pull_request.title }}" },
  },
  "on-review": {
    ...BASE,
    on: [
      {
        github: {
          pull_request_review: ["submitted"],
          if: {
            "review.state": "changes_requested",
            "review.author_association": ["OWNER", "MEMBER"],
          },
        },
      },
      { manual: {} },
    ],
  },
  "on-workflow-run": {
    ...BASE,
    on: [
      {
        github: {
          workflow_run: ["completed"],
          workflows: ["CI"],
          if: { "workflow_run.conclusion": "failure" },
        },
      },
    ],
    brief: { template: "CI failed on {{ event.workflow_run.head_branch }}" },
  },
  nightly: {
    ...BASE,
    on: [{ schedule: { cron: "0 3 * * *" } }, { manual: {} }],
    brief: { template: "Tidy up ({{ job.trigger }})" },
    timeout_minutes: 30,
  },
  "by-hand": {
    ...BASE,
    on: [{ manual: {} }],
    brief: { template: "Tidy up" },
    secrets: undefined,
  },
};

const jobs = Object.entries(jobsField.parse(JOBS)).map(
  ([name, spec]) => ({ name, ...spec }) as SetupJob,
);
const workflow = (job: SetupJob, tested = null as SetupJob["host"] | null) =>
  jobWorkflow(
    job,
    {
      tested: tested ? { [tested]: "2.1.400" } : null,
      connect: null,
    },
    "1.2.3",
  );
const parsed = (job: SetupJob) =>
  parse(workflow(job).content.toString()) as {
    on: Record<string, unknown>;
    permissions: object;
    concurrency?: object;
    jobs: {
      run: {
        if?: string;
        concurrency: { group: string; "cancel-in-progress": boolean };
        "timeout-minutes": number;
        permissions: Record<string, string>;
        steps: { uses?: string; run?: string; env?: Record<string, string> }[];
      };
    };
  };

describe("a job's workflow", () => {
  test.each(jobs.map((job) => [job.name, job] as const))(
    "%s: the workflow is as snapshotted",
    async (name, job) => {
      const file = workflow(job);
      expect(file.path).toBe(`.github/workflows/nodrail-job-${name}.yml`);
      await expect(file.content.toString()).toMatchFileSnapshot(
        join(FIXTURES, `nodrail-job-${name}.yml`),
      );
    },
  );

  test("a job whose inputs read Cloud passes NODRAIL_TOKEN to nodrail job run, and skips forks", () => {
    const job = {
      ...jobs.find((one) => one.name === "by-hand")!,
      brief: {
        template: "{{ inputs.card }}",
        inputs: { card: { query: "q", limit: 0, source: "cloud" as const } },
      },
    } as SetupJob;
    const run = parsed(job).jobs.run;
    const step = run.steps.find((each) => each.run?.includes("job run"))!;
    expect(step.env).toEqual({ NODRAIL_TOKEN: "${{ secrets.NODRAIL_TOKEN }}" });
    expect(gatesOf(job).secrets).toBe(true);
    // Listed under secrets, it is passed once.
    const listed = parsed({ ...job, secrets: ["NODRAIL_TOKEN"] }).jobs.run;
    expect(
      listed.steps.find((each) => each.run?.includes("job run"))!.env,
    ).toEqual({ NODRAIL_TOKEN: "${{ secrets.NODRAIL_TOKEN }}" });
  });

  test("connected: the agent's job has no OIDC token; two reporting jobs around it hold one", async () => {
    const job = jobs.find((one) => one.name === "on-issue")!;
    const text = jobWorkflow(
      job,
      {
        tested: null,
        connect: {
          url: "https://nodrail.example",
          workspace: "acme",
          environment: "production",
          decide: "cloud",
          enforce: "on",
        },
      },
      "1.2.3",
    ).content.toString();
    await expect(text).toMatchFileSnapshot(
      join(FIXTURES, "nodrail-job-connected.yml"),
    );
    type Job = {
      if?: string;
      needs?: string | string[];
      permissions: Record<string, string>;
      outputs?: Record<string, string>;
      steps: { uses?: string; run?: string; env?: Record<string, string> }[];
    };
    const { jobs: all } = parse(text) as { jobs: Record<string, Job> };
    expect(Object.keys(all)).toEqual(["started", "run", "finished"]);
    const { started, run, finished } = all as Record<string, Job>;
    // The agent's job: no OIDC token, after the start, its outcome as hints.
    expect(run!.permissions["id-token"]).toBeUndefined();
    expect(run!.needs).toBe("started");
    expect(run!.if).toBe("!cancelled() && needs.started.result != 'skipped'");
    expect(run!.outputs).toEqual({
      outcome: "${{ steps.job.outputs.outcome }}",
      exit_code: "${{ steps.job.outputs.exit_code }}",
    });
    // The start: under the job's filter, reads the checkout, no secrets.
    expect(started!.if).toBe(parsed(job).jobs.run.if);
    expect(started!.permissions).toEqual({
      contents: "read",
      "id-token": "write",
    });
    // The end: after the agent's job whatever its result, no checkout at all.
    expect(finished!.needs).toEqual(["started", "run"]);
    expect(finished!.if).toBe("always() && needs.started.outputs.run != ''");
    expect(finished!.permissions).toEqual({ "id-token": "write" });
    expect(
      finished!.steps.some((step) => step.uses?.includes("checkout")),
    ).toBe(false);
    const report = finished!.steps.at(-1)!;
    expect(report.env).toMatchObject({
      NODRAIL_JOB_RESULT: "${{ needs.run.result }}",
      NODRAIL_JOB_OUTCOME: "${{ needs.run.outputs.outcome }}",
      NODRAIL_RUN: "${{ needs.started.outputs.run }}",
      NODRAIL_WORKSPACE: "${{ vars.NODRAIL_WORKSPACE }}",
    });
    for (const reporting of [started!, finished!]) {
      const steps = JSON.stringify(reporting.steps);
      // Only nodrail, pinned and signature-checked; no host, no secret.
      expect(steps).toContain("npm install --ignore-scripts");
      expect(steps).toContain("@nodrail/cli@1.2.3");
      expect(steps).toContain("npm audit signatures");
      expect(steps).not.toContain("claude-code");
      expect(steps).not.toContain("secrets.");
      expect(steps).not.toContain("nodrail apply");
      expect(reporting.steps.at(-1)!.run).toContain("nodrail job report");
    }
    // Not connected: one job, no OIDC token anywhere.
    for (const one of jobs)
      expect(workflow(one).content.toString()).not.toContain("id-token");
  });

  test("GitHub starts it on the job's triggers, filtered by their if", () => {
    expect(parsed(jobs[0]!).on).toEqual({ issues: { types: ["labeled"] } });
    expect(parsed(jobs[0]!).jobs.run.if).toBe(
      "((github.event_name == 'issues' && github.event.action == 'labeled') && github.event.label.name == 'agent')",
    );
    const run = parsed(jobs.find((job) => job.name === "on-workflow-run")!);
    expect(run.on).toEqual({
      workflow_run: { workflows: ["CI"], types: ["completed"] },
    });
    const nightly = parsed(jobs.find((job) => job.name === "nightly")!);
    expect(nightly.on).toEqual({
      schedule: [{ cron: "0 3 * * *" }],
      workflow_dispatch: null,
    });
    // No if, no filter: the on: alone says when.
    expect(nightly.jobs.run.if).toBeUndefined();
    const review = parsed(jobs.find((job) => job.name === "on-review")!);
    expect(review.jobs.run.if).toBe(
      "((github.event_name == 'pull_request_review' && github.event.action == 'submitted' && github.event.pull_request.head.repo.full_name == github.repository) && github.event.review.state == 'changes_requested' && (github.event.review.author_association == 'OWNER' || github.event.review.author_association == 'MEMBER')) || github.event_name == 'workflow_dispatch'",
    );
    // A job that needs secrets skips a fork's pull request, which gets none.
    expect(
      parsed(jobs.find((job) => job.name === "on-pull-request")!).jobs.run.if,
    ).toBe(
      "(github.event_name == 'pull_request' && (github.event.action == 'opened' || github.event.action == 'synchronize') && github.event.pull_request.head.repo.full_name == github.repository)",
    );
    expect(
      parsed({
        ...jobs.find((job) => job.name === "on-pull-request")!,
        secrets: [],
      }).jobs.run.if,
    ).toBeUndefined();
    expect(run.jobs.run.if).toBe(
      "((github.event_name == 'workflow_run' && github.event.action == 'completed' && github.event.workflow.name == 'CI' && github.event.workflow_run.head_repository.full_name == github.repository && (github.event.workflow_run.event == 'push' || github.event.workflow_run.event == 'pull_request' || github.event.workflow_run.event == 'schedule' || github.event.workflow_run.event == 'workflow_dispatch' || github.event.workflow_run.event == 'merge_group')) && github.event.workflow_run.conclusion == 'failure')",
    );
  });

  test("each workflow_run trigger takes only the workflows it names", () => {
    const [job] = Object.entries(
      jobsField.parse({
        two: {
          ...BASE,
          on: [
            {
              github: {
                workflow_run: ["completed"],
                workflows: ["CI"],
                if: { "workflow_run.conclusion": "failure" },
              },
            },
            {
              github: {
                workflow_run: ["completed"],
                workflows: ["Release", "Deploy"],
              },
            },
          ],
        },
      }),
    ).map(([name, spec]) => ({ name, ...spec }) as SetupJob);
    const flow = parsed(job!);
    // GitHub's on: takes every named workflow's runs...
    expect(flow.on).toEqual({
      workflow_run: {
        workflows: ["CI", "Release", "Deploy"],
        types: ["completed"],
      },
    });
    // ...and each trigger's condition only its own.
    expect(flow.jobs.run.if).toBe(
      "((github.event_name == 'workflow_run' && github.event.action == 'completed' && github.event.workflow.name == 'CI' && github.event.workflow_run.head_repository.full_name == github.repository && (github.event.workflow_run.event == 'push' || github.event.workflow_run.event == 'pull_request' || github.event.workflow_run.event == 'schedule' || github.event.workflow_run.event == 'workflow_dispatch' || github.event.workflow_run.event == 'merge_group')) && github.event.workflow_run.conclusion == 'failure') || (github.event_name == 'workflow_run' && github.event.action == 'completed' && (github.event.workflow.name == 'Release' || github.event.workflow.name == 'Deploy') && github.event.workflow_run.head_repository.full_name == github.repository && (github.event.workflow_run.event == 'push' || github.event.workflow_run.event == 'pull_request' || github.event.workflow_run.event == 'schedule' || github.event.workflow_run.event == 'workflow_dispatch' || github.event.workflow_run.event == 'merge_group'))",
    );
  });

  test("a value in a filter stays a string literal", () => {
    const [job] = Object.entries(
      jobsField.parse({
        quote: {
          ...BASE,
          on: [
            {
              github: {
                issues: ["labeled"],
                if: { "label.name": "it's' || true || '", "issue.number": 7 },
              },
            },
          ],
        },
      }),
    ).map(([name, spec]) => ({ name, ...spec }) as SetupJob);
    expect(parsed(job!).jobs.run.if).toBe(
      "((github.event_name == 'issues' && github.event.action == 'labeled') && github.event.label.name == 'it''s'' || true || ''' && github.event.issue.number == 7)",
    );
    expect(
      jobsField.safeParse({
        x: {
          ...BASE,
          on: [
            {
              github: {
                issues: ["labeled"],
                if: { "label.name": "${{ secrets.TOKEN }}" },
              },
            },
          ],
        },
      }).error?.issues[0]?.message,
    ).toBe("No ${{ in a value");
  });

  test("no event text, and no expression at all, reaches a run: script", () => {
    for (const job of jobs) {
      const steps = parsed(job).jobs.run.steps;
      const scripts = steps.flatMap((step) => (step.run ? [step.run] : []));
      // Install, set up, (with contents: write) give git the job's token, run.
      const pushes = job.github?.permissions?.contents === "write";
      expect(scripts.length, job.name).toBe(pushes ? 4 : 3);
      if (pushes) expect(scripts.at(-2), job.name).toBe("gh auth setup-git");
      for (const script of scripts) {
        expect(script, job.name).not.toContain("${{");
        expect(script, job.name).not.toContain("github.event");
      }
      // The event reaches nodrail as a file, named by the runner.
      expect(scripts.at(-1)).toBe(
        `export PATH="$RUNNER_TEMP/nodrail/bin:$PATH"\nnodrail job run ${job.name} --event "$GITHUB_EVENT_PATH" --github-event "$GITHUB_EVENT_NAME"\n`,
      );
      // Expressions appear only where GitHub reads them as values: the
      // concurrency group, the filter, and secrets and the token in env.
      const text = workflow(job).content.toString();
      for (const line of text
        .split("\n")
        .filter((each) => each.includes("${{")))
        expect(line, job.name).toMatch(
          /^ {6}group: |^ {10}[A-Z_]+: \$\{\{ (secrets\.[A-Z_]+|github\.token) \}\}( #.*)?$/,
        );
    }
  });

  test("its token reads the code and writes only what the job declares", () => {
    for (const job of jobs) {
      const flow = parsed(job);
      expect(flow.permissions, job.name).toEqual({});
      const declared = job.github?.permissions ?? {};
      expect(flow.jobs.run.permissions, job.name).toEqual({
        contents: "read",
        ...declared,
      });
      expect(flow.jobs.run.permissions["id-token"], job.name).toBeUndefined();
      // The agent gets the token only when it may write with it.
      const env = flow.jobs.run.steps.at(-1)!.env ?? {};
      expect("GH_TOKEN" in env, job.name).toBe(
        Object.values(declared).includes("write"),
      );
    }
  });

  test("runs of one job on one key value wait for each other; nothing is cancelled", () => {
    const groups = Object.fromEntries(
      jobs.map((job) => [job.name, parsed(job).jobs.run.concurrency]),
    );
    // On the job, under its if: a skipped event never replaces a waiting run.
    expect(parsed(jobs[0]!).concurrency).toBeUndefined();
    expect(groups["on-issue"]).toEqual({
      group: "nodrail-job-on-issue-${{ github.event.issue.number }}",
      "cancel-in-progress": false,
    });
    expect(groups["on-comment"]!.group).toBe(
      "nodrail-job-on-comment-GH-${{ github.event.issue.number }}",
    );
    expect(groups.nightly!.group).toBe("nodrail-job-nightly");
  });

  test("its timeout covers every attempt and setting up", () => {
    expect(parsed(jobs[0]!).jobs.run["timeout-minutes"]).toBe(60 * 2 + 15);
    expect(
      parsed(jobs.find((job) => job.name === "nightly")!).jobs.run[
        "timeout-minutes"
      ],
    ).toBe(45);
  });

  test("it installs this nodrail and the host at exact versions, checks their signatures, then runs scripts", () => {
    const steps = parsed(jobs[0]!).jobs.run.steps;
    expect(steps[2]!.run!.split("\n")).toEqual([
      'mkdir -p "$RUNNER_TEMP/nodrail"/bin && cd "$RUNNER_TEMP/nodrail"',
      `echo '{"private":true}' > package.json`,
      `npm install --ignore-scripts --no-audit --no-fund @nodrail/cli@1.2.3 @anthropic-ai/claude-code@${HOST_PACKAGES["claude-code"].version}`,
      // npm can't check a global install's signatures: hence a folder.
      "npm audit signatures",
      // Claude Code's install script places its native binary.
      "npm rebuild @anthropic-ai/claude-code",
      // Only these two on PATH: no other package's command shadows git or gh.
      "ln -s ../node_modules/.bin/nodrail bin/nodrail",
      "ln -s ../node_modules/.bin/claude bin/claude",
      "",
    ]);
    // No secret is in the environment while packages are installed.
    expect(steps[2]!.env).toBeUndefined();
    expect(steps[3]!.run).toBe(
      'export PATH="$RUNNER_TEMP/nodrail/bin:$PATH"\nnodrail apply --runtime claude-code --yes\n',
    );
    const tested = parse(
      workflow(jobs[0]!, "claude-code").content.toString(),
    ) as ReturnType<typeof parsed>;
    expect(tested.jobs.run.steps[2]!.run).toContain(
      "@anthropic-ai/claude-code@2.1.400",
    );
  });

  test("its actions are pinned by commit, as this repository's workflows pin them", () => {
    const ours = readdirSync(join(REPO, ".github/workflows"))
      .map((file) =>
        readFileSync(join(REPO, ".github/workflows", file), "utf8"),
      )
      .join("\n");
    for (const pinned of Object.values(WORKFLOW_ACTIONS)) {
      expect(pinned).toMatch(/^[\w-]+\/[\w-]+@[0-9a-f]{40} # v[\d.]+$/);
      expect(ours).toContain(`uses: ${pinned}`);
    }
    for (const job of jobs)
      for (const step of parsed(job).jobs.run.steps)
        if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
  });

  // workflow-audit runs zizmor on the snapshots in CI; here, when it's installed.
  const zizmor = findOnPath("zizmor", process.env);
  test.skipIf(zizmor === null)("zizmor finds nothing in them", () => {
    const audit = spawnSync(
      zizmor!,
      [
        "--offline",
        "--persona=auditor",
        ...readdirSync(FIXTURES).map((file) => join(FIXTURES, file)),
      ],
      { encoding: "utf8" },
    );
    expect(audit.stdout + audit.stderr).toContain("No findings to report");
    expect(audit.status).toBe(0);
  });
});

const PROJECT = `jobs:
  triage:
    on: [{ github: { issues: [opened], if: { issue.author_association: [OWNER, MEMBER] } } }, { manual: {} }]
    runs_on: github-actions
    team: release
    host: claude-code
    brief: { template: "Triage {{ event.issue.title }}" }
    secrets: [ANTHROPIC_API_KEY]
`;

describe("the workflow as a setup file", { timeout: 60_000 }, () => {
  test("plan shows it, apply writes it, status reads it, destroy takes it out", async () => {
    const p = await locked({
      ...RESOURCES,
      "nodrail.yaml": `${RESOURCES["nodrail.yaml"]}${PROJECT}`,
    });
    const path = ".github/workflows/nodrail-job-triage.yml";
    const plan = await p.run("plan");
    expect(plan.code).toBe(0);
    expect(plan.out).toContain(`+ ${path}`);
    expect(plan.out).toContain(
      `Job triage runs on GitHub Actions, in ${path}, on issues (opened) where issue.author_association is one of OWNER, MEMBER; workflow_dispatch.`,
    );
    expect((await p.run("apply", "--yes")).code).toBe(0);
    const [job] = Object.entries(jobsField.parse(parse(PROJECT).jobs)).map(
      ([name, spec]) => ({ name, ...spec }) as SetupJob,
    );
    expect(p.read(path)).toBe(
      jobWorkflow(
        job!,
        { tested: null, connect: null },
        VERSION,
      ).content.toString(),
    );
    // Agents can't change it: it runs with the job's secrets.
    expect(p.read(".nodrail/protected.txt").split("\n")).toContain(path);
    const status = await p.run("status");
    expect(status.code).toBe(0);
    // Edited by hand, it is drift; apply then leaves it alone.
    p.write(path, `${p.read(path)}# mine\n`);
    const drift = await p.run("status");
    expect(drift.code).toBe(1);
    expect(drift.out).toContain(path);
    const again = await p.run("plan");
    expect(again.out).toMatch(new RegExp(`! ${path.replaceAll(".", "\\.")}`));
    p.write(path, p.read(path).replace("# mine\n", ""));
    // Taken out with the rest of the setup.
    expect((await p.run("destroy", "--yes")).code).toBe(0);
    expect(existsSync(join(p.cwd, path))).toBe(false);
  });

  test("a job no longer on GitHub Actions takes its workflow out at the next apply", async () => {
    const p = await locked({
      ...RESOURCES,
      "nodrail.yaml": `${RESOURCES["nodrail.yaml"]}${PROJECT}`,
    });
    expect((await p.run("apply", "--yes")).code).toBe(0);
    const path = ".github/workflows/nodrail-job-triage.yml";
    expect(existsSync(join(p.cwd, path))).toBe(true);
    p.write(
      "nodrail.yaml",
      p
        .read("nodrail.yaml")
        .replace(
          "[{ github: { issues: [opened], if: { issue.author_association: [OWNER, MEMBER] } } }, { manual: {} }]",
          "[{ manual: {} }]",
        )
        .replace("runs_on: github-actions", "runs_on: local"),
    );
    expect((await p.run("policy", "lock")).code).toBe(0);
    const plan = await p.run("plan");
    expect(plan.out).toContain(`- ${path}`);
    expect((await p.run("apply", "--yes")).code).toBe(0);
    expect(existsSync(join(p.cwd, path))).toBe(false);
  });
});

test("plan says when a job reading Cloud keeps NODRAIL_TOKEN from a hook that asks Cloud about evidence", () => {
  const reading = {
    ...jobs.find((one) => one.name === "by-hand")!,
    name: "reader",
    brief: {
      template: "{{ inputs.card }}",
      inputs: { card: { query: "q", limit: 0, source: "cloud" as const } },
    },
  } as SetupJob;
  const setup = { jobs: [reading] } as ProjectSetup;
  const evidence = [{ path: EVIDENCE_FILE }];
  expect(withheldTokenNotes(setup, evidence)).toEqual([
    expect.stringContaining(
      "Job reader reads Cloud, so its host doesn't get NODRAIL_TOKEN",
    ),
  ]);
  // No evidence asked of Cloud, or the token listed for the agent: nothing to say.
  expect(withheldTokenNotes(setup, [])).toEqual([]);
  expect(
    withheldTokenNotes(
      { jobs: [{ ...reading, secrets: ["NODRAIL_TOKEN"] }] } as ProjectSetup,
      evidence,
    ),
  ).toEqual([]);
});
