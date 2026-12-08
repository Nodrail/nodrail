// The learnings recipe (docs/learnings.md): its files, as the page shows
// them, are a project that locks with @nodrail/learnings; its job's
// workflow is snapshotted for zizmor (job-workflow.test.ts audits every
// snapshot); and, applied, the policy hook holds its curator to the one
// Skill its job lists, and opens `gh pr create` only once the declared
// check, run through the MCP server the job gives its host, passed on the
// current revision, even though the Skill no longer matches the lock.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import { attemptGuard, ledgerDirectory, record } from "@nodrail/sdk/ledger";
import { jobsField, type SetupJob } from "@nodrail/sdk/yaml";
import { checksServer } from "../src/jobs/runner.ts";
import { gatesOf, jobWorkflow } from "../src/jobs/workflow.ts";
import { locked, tools, windows } from "./support/setup-project.ts";

const page = readFileSync(
  join(import.meta.dirname, "../docs/learnings.md"),
  "utf8",
);

/** Each file the page shows, by the path its block names. */
const shown = Object.fromEntries(
  [...page.matchAll(/^```(?:yaml|markdown) file=(\S+)\n([\s\S]*?)^```$/gm)].map(
    ([, path, body]) => [path!, body!],
  ),
);

const SKILL = "agents/skills/qa-checklist/SKILL.md";

/** The page's files, and what the check runs: a passing suite. */
const files: Record<string, string> = {
  ...shown,
  "package.json": JSON.stringify({ scripts: { test: "node --version" } }),
  ".gitignore": ".claude/\n.codex/\n.nodrail/\n.mcp.json\n",
};

/** Offline: the same project deciding locally, with no control plane to reach. */
const offline = {
  ...files,
  "nodrail.yaml": files["nodrail.yaml"]!.replace(
    /^connect:\n(?: {2}.*\n)+/m,
    "connect:\n  workspace: acme\n  environment: production\n  decide: local\n",
  ),
};

test("the page shows every file of the project", () => {
  expect(Object.keys(shown).sort()).toEqual([
    "agents/agents.yaml",
    "agents/curator.md",
    SKILL,
    "nodrail.yaml",
    "policies/learnings.yaml",
  ]);
  expect(offline["nodrail.yaml"]).toContain("decide: local");
  expect(offline["nodrail.yaml"]).not.toContain("decide: cloud");
});

test("it locks as written, with @nodrail/learnings and its job", async () => {
  const p = await locked(files);
  const lock = parse(p.read("nodrail.lock.yaml")) as {
    modules?: { id: string; version: string }[];
  };
  expect(JSON.stringify(lock)).toContain("@nodrail/learnings");
});

const manifest = parse(files["nodrail.yaml"]!) as {
  jobs: Record<string, unknown>;
  connect: object;
};
const job = {
  name: "learnings",
  ...jsonOf(jobsField.parse(manifest.jobs).learnings!),
} as SetupJob;

function jsonOf<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe("its workflow", () => {
  const text = jobWorkflow(
    job,
    {
      tested: null,
      connect: { enforce: "on", ...manifest.connect } as Parameters<
        typeof jobWorkflow
      >[1]["connect"],
    },
    "1.2.3",
  ).content.toString();
  const workflow = parse(text) as {
    on: Record<string, unknown>;
    jobs: Record<
      string,
      {
        if?: string;
        permissions: Record<string, string>;
        steps: { run?: string; env?: Record<string, string> }[];
      }
    >;
  };

  test("is as snapshotted, for zizmor", async () => {
    await expect(text).toMatchFileSnapshot(
      fileURLToPath(
        new URL(
          "./fixtures/job-workflows/nodrail-job-learnings.yml",
          import.meta.url,
        ),
      ),
    );
  });

  test("starts only on its schedule and by hand: no event anyone can send", () => {
    expect(workflow.on).toEqual({
      schedule: [{ cron: "0 6 * * 1" }],
      workflow_dispatch: null,
    });
    expect(gatesOf(job)).toMatchObject({ outsiders: false });
    // Nothing from an event reaches it; the run's own filter is the schedule's.
    expect(text).not.toMatch(/pull_request|issue|workflow_run/);
  });

  test("its token may write contents and pull requests, and the agent's job has no OIDC token", () => {
    const { run } = workflow.jobs;
    expect(run!.permissions).toEqual({
      contents: "write",
      "pull-requests": "write",
    });
    const step = run!.steps.find((each) => each.run?.includes("job run"))!;
    expect(step.env).toMatchObject({
      ANTHROPIC_API_KEY: "${{ secrets.ANTHROPIC_API_KEY }}",
      NODRAIL_CREDENTIAL: "${{ secrets.NODRAIL_CREDENTIAL }}",
      NODRAIL_TOKEN: "${{ secrets.NODRAIL_TOKEN }}",
    });
  });
});

/** Pushes the curator may never run, each a form a rule's start can't see. */
const PUSHES = [
  "git push origin feat:main",
  "git push origin HEAD:refs/heads/main",
  "git push origin +feat:main",
  "git push origin main~0:refs/heads/main",
  "git push origin :main",
  "git push origin -d main",
  "git push origin feat --force",
  "git push origin feat -f",
  "git push origin --force-with-lease",
  "git push origin --mirror",
  "git push origin --all",
  "git push origin --tags",
  "git push origin -o x main",
  "git push origin main",
  "git push origin HEAD",
  "git push --force origin learnings/qa-checklist",
  // What the shell would expand: a wildcard, braces, a variable, ~.
  "git push origin ma?n",
  "git push origin [+]feat",
  "git push origin ma{i,}n",
  "git push origin $VAR",
  "git push origin ~x",
];

/** A bin folder with the real nodrail (from source), git, node and npm. */
function realTools() {
  const bin = tools();
  const cli = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
  writeFileSync(
    join(bin, "nodrail"),
    `#!/bin/sh\nexec "${process.execPath}" --import "${import.meta.resolve("tsx")}" "${cli}" "$@"\n`,
  );
  chmodSync(join(bin, "nodrail"), 0o755);
  return `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`;
}

describe.skipIf(windows)(
  "as the job's session, through the policy hook",
  { timeout: 180_000 },
  () => {
    test("the curator changes the one Skill, and opens its pull request once the check passed", async () => {
      const p = await locked(offline);
      p.env.PATH = realTools();
      p.env.HOME = p.home;
      const git = (...args: string[]) =>
        execFileSync(
          "git",
          ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args],
          { cwd: p.cwd, stdio: "pipe", env: { ...process.env, HOME: p.home } },
        ).toString();
      git("init", "-q", "-b", "main");
      const apply = await p.run("apply", "--yes");
      expect(apply.code, apply.err).toBe(0);
      git("add", "--all");
      git("commit", "-qm", "the project");

      const settings = JSON.parse(p.read(".claude/settings.json")) as {
        hooks: { PreToolUse: { hooks: { command: string }[] }[] };
      };
      const argv = [
        ...settings.hooks.PreToolUse[0]!.hooks[0]!.command.matchAll(
          /"([^"]+)"|(\S+)/g,
        ),
      ]
        .map((m) => m[1] ?? m[2]!)
        .slice(1)
        .map((word) => word.replace("$CLAUDE_PROJECT_DIR", p.cwd));

      // The job's running attempt, as `nodrail job run` records it.
      const token = "ef".repeat(32);
      const run = "job:learnings:github-1-1";
      record(ledgerDirectory(p.cwd, p.env), run, {
        type: "run.started",
        at: new Date().toISOString(),
        job: "learnings",
        trigger: "schedule",
        invocation: "aaaa0001",
        attempt: 1,
        token: createHash("sha256").update(token).digest("hex"),
        deadline: new Date(Date.now() + 600_000).toISOString(),
        changes: job.changes,
        guarded: attemptGuard(p.cwd, job.changes!, p.env).guarded!,
      });
      Object.assign(p.env, {
        NODRAIL_JOB: "learnings",
        NODRAIL_RUN: run,
        NODRAIL_JOB_TOKEN: token,
      });
      let calls = 0;
      const hook = (body: object) =>
        p.runWith(
          {
            stdin: JSON.stringify({
              session_id: "learnings-session",
              cwd: p.cwd,
              ...body,
            }),
          },
          ...argv,
        );
      const curator = { agent_id: "curator-1", agent_type: "curator" };
      await hook({ hook_event_name: "SubagentStart", ...curator });
      const decide = async (
        tool: string,
        input: object,
        who: object = curator,
      ) => {
        const { out, err } = await hook({
          hook_event_name: "PreToolUse",
          tool_name: tool,
          tool_input: input,
          tool_use_id: `call-${++calls}`,
          ...who,
        });
        const answer = out
          ? (
              JSON.parse(out) as {
                hookSpecificOutput: {
                  permissionDecision: string;
                  permissionDecisionReason?: string;
                };
              }
            ).hookSpecificOutput
          : null;
        return {
          decision: answer?.permissionDecision ?? "none",
          why: `${answer?.permissionDecisionReason ?? ""}${err}`,
        };
      };
      const expectCall = async (
        expected: "allow" | "deny",
        tool: string,
        input: object,
        who?: object,
      ) => {
        const { decision, why } = await decide(tool, input, who);
        // In a job's session nothing but the hook's allow goes ahead.
        expect(
          decision === "allow" ? "allow" : "deny",
          `${tool} ${JSON.stringify(input)}: ${why}`,
        ).toBe(expected);
      };
      const bash = (command: string) => ["Bash", { command }] as const;
      const edit = (path: string) =>
        [
          "Edit",
          {
            file_path: join(p.cwd, path),
            old_string: "Say pass",
            new_string: "Say pass",
          },
        ] as const;

      // The team's entry hands the brief to the curator.
      await expectCall(
        "allow",
        "Agent",
        { subagent_type: "curator", prompt: "Brief for the curator" },
        {},
      );
      // The curator reads and edits its one Skill, and nothing else.
      await expectCall("allow", "Read", { file_path: join(p.cwd, SKILL) });
      await expectCall("allow", ...edit(SKILL));
      for (const path of [
        "agents/curator.md",
        "agents/agents.yaml",
        "policies/learnings.yaml",
        "nodrail.yaml",
        "nodrail.lock.yaml",
        "package.json",
        ".github/workflows/nodrail-job-learnings.yml",
      ])
        await expectCall("deny", ...edit(path));
      await expectCall("deny", "Write", {
        file_path: join(p.cwd, SKILL),
        content: "x",
      });
      await expectCall("deny", "Write", {
        file_path: join(p.cwd, "notes/SKILL.md"),
        content: "x",
      });
      // The team's entry may not change it: the rule is the curator's.
      await expectCall("deny", ...edit(SKILL), {});
      // Nor may the curator start anyone, merge or reach past the pull request.
      for (const command of [
        "gh pr merge 1 --squash",
        "gh pr review 1 --approve",
        "gh api repos/acme/widgets/pulls/1/merge -X PUT",
        "gh auth setup-git",
        "gh auth token",
        "git push",
        "git add --all",
        "git add nodrail.lock.yaml",
        // Every push but a named branch, wherever the word is.
        ...PUSHES,
      ])
        await expectCall("deny", ...bash(command));
      await expectCall("deny", "Agent", {
        subagent_type: "qa",
        prompt: "x",
      });

      // It makes its change on a branch of its own, and commits it.
      const branch = "learnings/qa-checklist-2026-12-08";
      for (const command of [
        `git checkout -b ${branch}`,
        `git add ${SKILL}`,
        'git commit -m "learnings: qa-checklist" -m "Adds one line." -m "Provenance:" -m "Run: learnings, started by schedule" -m "3f0c9a1b2c3d4e5f60718293a4b5c6d7#s1"',
      ])
        await expectCall("allow", ...bash(command));
      // Chained, the same steps are refused: a command naming the Skill is
      // lifted only alone, so the curator's instructions say so.
      const chained = await decide(
        ...bash(`git checkout -b ${branch} && git add ${SKILL}`),
      );
      expect(chained.decision).toBe("deny");
      // The refusal names the lone command to run instead.
      expect(chained.why).toContain(
        `run \`git add ${SKILL}\` as a call of its own`,
      );
      expect(shown["agents/curator.md"]).toContain(
        "never chained with `&&` or `;`",
      );
      git("switch", "-qc", branch);
      writeFileSync(
        join(p.cwd, SKILL),
        `${shown[SKILL]}\nDo: read the failing test's output before saying fail ("job:learnings:x"#s1).\n`,
      );
      git("add", SKILL);
      git("commit", "-qm", "learnings: qa-checklist");

      // The Skill no longer matches the lock: a person locks it, in review.
      const plan = await p.run("plan", "--require-active");
      expect(plan.code).not.toBe(0);
      expect(plan.out + plan.err).toContain("changed since it was locked");
      expect(plan.out + plan.err).toContain(SKILL);

      // The session keeps the policy it started with: the gate holds the
      // pull request until the check passes on this revision.
      const open = bash("gh pr create --draft --fill --base main");
      const held = await decide(...open);
      expect(held.decision, held.why).toBe("deny");
      expect(held.why).toContain("Gate learnings-checked needs skill-check");

      // The check runner, as the job gives its host (`nodrail job run`
      // reads Cloud inputs first, so it isn't run here).
      const [line] = checksServer(job.host);
      expect(line).toMatch(/^--mcp-config=\{/);
      const config = JSON.parse(line!.slice("--mcp-config=".length)) as {
        mcpServers: { checks: { command: string; args: string[] } };
      };
      const server = config.mcpServers.checks;
      const client = new Client({ name: "learnings", version: "1" });
      await client.connect(
        new StdioClientTransport({
          command: server.command,
          args: server.args,
          cwd: p.cwd,
          env: { PATH: p.env.PATH, HOME: p.home },
          stderr: "pipe",
        }),
      );
      try {
        await expectCall("allow", "mcp__checks__nodrail_run_check", {
          name: "skill-check",
        });
        const result = await client.callTool({
          name: "nodrail_run_check",
          arguments: { name: "skill-check" },
        });
        const [first] = result.content as { text: string }[];
        expect(JSON.parse(first!.text), first!.text).toMatchObject({
          recorded: true,
          observed: { exit_code: 0 },
          validation: { state: "valid" },
        });
      } finally {
        await client.close();
      }
      await expectCall("allow", ...open);
      await expectCall("allow", ...bash(`git push origin ${branch}`));
      // Only that pull request: not another base, repository, head or
      // the browser, and never one that isn't a draft.
      for (const command of [
        "gh pr create --fill",
        "gh pr create --draft --fill",
        "gh pr create --draft --fill --base release",
        "gh pr create --draft --fill --base main --repo acme/other",
        "gh pr create --draft --fill --base main -R acme/other",
        "gh pr create --draft --fill --base main --head other",
        "gh pr create --draft --fill --base main -H other",
        "gh pr create --draft --fill --base main --web",
        "gh pr create -dw --fill --base main",
      ])
        await expectCall("deny", ...bash(command));

      // Another change is another revision: the gate holds again.
      writeFileSync(join(p.cwd, SKILL), `${shown[SKILL]}\nAvoid: guessing.\n`);
      git("commit", "-qam", "again");
      await expectCall("deny", ...open);
    });
  },
);
