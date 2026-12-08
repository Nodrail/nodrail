// A job's `changes`: the setup files its own session may change. The lock
// takes only Skill files of declared Agents, named where they are. The
// policy hook lifts its setup guard for exactly those files, only in a
// session the ledger shows as that job's running attempt, only for the
// name as listed (no `..`, no link on the way, no listed name that now
// leads elsewhere); the rules still decide, and their denies still win.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  linkSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  attemptGuard,
  ledgerDirectory,
  readRun,
  record,
} from "@nodrail/sdk/ledger";
import { jobsField } from "@nodrail/sdk/yaml";
import {
  locked,
  project,
  RESOURCES,
  windows,
} from "./support/setup-project.ts";

const SKILL = "skills/release-notes/SKILL.md";

const jobs = (changes: string, extra = "") => `jobs:
  curate:
    on: [{ manual: {} }]
    runs_on: local
    agent: lead
    host: claude-code
    brief: { template: "Curate" }
    changes: ${changes}
${extra}`;

/** Every change the rules allow, so the guard alone decides; one deny. */
const POLICY = `- required_engine_version: 6
- rule: Read anything
  tool: files
  operation: file.read
  resource: { kind: file, match: any }
  effect: allow
- rule: Edit anything
  tool: files
  operation: file.edit
  resource: { kind: file, match: any }
  effect: allow
- rule: Write anything
  tool: files
  operation: file.write
  resource: { kind: file, match: any }
  effect: allow
- rule: Stage changes
  command: { prefix: git add }
  effect: allow
- list: file_commands
  items: [cat, git diff, git mv, git checkout, git restore, ln, cp, mv, rm, cd, touch]
- rule: Move, copy, link and remove anything
  command: { list: file_commands, match: prefix }
  effect: allow
- rule: Never write a Skill whole
  tool: files
  operation: file.write
  resource: { kind: file, match: any }
  condition:
    - { field: file_name, op: eq, value: SKILL.md }
  effect: deny
`;

const manifest = (more: string) => `${RESOURCES["nodrail.yaml"]}${more}`;

describe("jobs.<name>.changes at lock time", () => {
  test("takes a declared Agent's Skill file", async () => {
    const p = await locked({
      ...RESOURCES,
      "nodrail.yaml": manifest(jobs(`[${SKILL}]`)),
    });
    expect((await p.run("plan")).err).toBe("");
  });

  test("its schema refuses ./, .., absolute paths, dot folders and wildcards", () => {
    for (const path of [
      "./skills/release-notes/SKILL.md",
      "skills/../nodrail.yaml",
      "/etc/passwd.md",
      ".claude/skills/x/SKILL.md",
      ".github/workflows/nodrail-job-curate.yml",
      ".nodrail/effective.yaml",
      "skills/*/SKILL.md",
      "skills\\release-notes\\SKILL.md",
    ]) {
      const parsed = jobsField.safeParse({
        curate: {
          on: [{ manual: {} }],
          runs_on: "local",
          agent: "lead",
          host: "claude-code",
          brief: { template: "x" },
          changes: [path],
        },
      });
      expect(parsed.success, path).toBe(false);
    }
    // A launcher's job has no session to lift anything in.
    expect(
      jobsField.safeParse({
        curate: {
          on: [{ manual: {} }],
          runs_on: "command",
          command: ["./launch.sh"],
          agent: "lead",
          host: "claude-code",
          brief: { template: "x" },
          changes: [SKILL],
        },
      }).error?.issues[0]?.message,
    ).toContain("runs_on: command");
  });

  test.each([
    ["nodrail.yaml", "isn't a Markdown file"],
    ["nodrail.lock.yaml", "isn't a Markdown file"],
    ["policies/base.yaml", "isn't a Markdown file"],
    ["resources/lead.md", "is an Agent's instructions"],
    ["README.md", "isn't in any declared Agent's skills folder"],
    ["skills/release-notes/gone.md", "isn't a file in the project"],
  ])("refuses %s: %s", async (path, said) => {
    const p = project({
      ...RESOURCES,
      "README.md": "# x\n",
      "nodrail.yaml": manifest(jobs(`[${path}]`)),
    });
    const lock = await p.run("policy", "lock");
    expect(lock.code).not.toBe(0);
    expect(lock.err).toContain(`changes: ${path} ${said}`);
  });

  test.skipIf(windows)(
    "refuses a Skill file reached through a link",
    async () => {
      const p = project({
        ...RESOURCES,
        "nodrail.yaml": manifest(jobs("[skills/release-notes/LINK.md]")),
      });
      symlinkSync("template.md", join(p.cwd, "skills/release-notes/LINK.md"));
      const lock = await p.run("policy", "lock");
      expect(lock.err).toContain(
        "changes: skills/release-notes/LINK.md is reached through a link",
      );
    },
  );
});

type Hooked = Awaited<ReturnType<typeof hooked>>;

/** The project applied, in git, and its Claude Code hook to call. */
async function hooked(changes = `[${SKILL}]`) {
  const p = await locked({
    ...RESOURCES,
    "nodrail.yaml": manifest(jobs(changes)),
    "policies/base.yaml": POLICY,
  });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: p.cwd });
  expect((await p.run("apply", "--yes")).code).toBe(0);
  p.env.HOME = p.home;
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
  let call = 0;
  const decide = async (
    tool: string,
    input: object,
    env: Record<string, string>,
    cwd = p.cwd,
  ) => {
    for (const name of ["NODRAIL_JOB", "NODRAIL_RUN", "NODRAIL_JOB_TOKEN"])
      delete p.env[name];
    Object.assign(p.env, env);
    const { out, err } = await p.runWith(
      {
        stdin: JSON.stringify({
          hook_event_name: "PreToolUse",
          session_id: `s-${++call}`,
          cwd,
          tool_name: tool,
          tool_input: input,
          tool_use_id: `call-${call}`,
        }),
      },
      ...argv,
    );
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
      decision: answer?.permissionDecision ?? "silent",
      why: `${answer?.permissionDecisionReason ?? ""}${err}`,
    };
  };
  const ledger = ledgerDirectory(p.cwd, p.env);
  const token = "ab".repeat(32);
  let runs = 0;
  /** An attempt of job curate, as nodrail job run records it. */
  const attempt = ({
    carried = token,
    deadline = new Date(Date.now() + 600_000),
    listed = [SKILL] as string[] | null,
    guarded = undefined as string | null | undefined,
  } = {}) => {
    const run = `job:curate:${++runs}`;
    record(ledger, run, {
      type: "run.started",
      at: new Date().toISOString(),
      job: "curate",
      trigger: "manual",
      invocation: "aaaa0001",
      attempt: 1,
      token: createHash("sha256").update(carried).digest("hex"),
      deadline: deadline.toISOString(),
      ...(listed ? { changes: listed } : {}),
      // The protected files as it starts, as nodrail job run records them.
      ...(listed && guarded !== null
        ? { guarded: guarded ?? attemptGuard(p.cwd, listed, p.env).guarded! }
        : {}),
    });
    return {
      run,
      env: {
        NODRAIL_JOB: "curate",
        NODRAIL_RUN: run,
        NODRAIL_JOB_TOKEN: token,
      },
      end: () =>
        record(ledger, run, {
          type: "run.finished",
          at: new Date().toISOString(),
          job: "curate",
          invocation: "aaaa0001",
          attempt: 1,
          outcome: "succeeded",
          exit_code: 0,
        }),
    };
  };
  const edit = (path: string) => ({
    file_path: path,
    old_string: "Steps.",
    new_string: "Steps, each cited.",
  });
  return { ...p, decide, attempt, edit, ledger };
}

/** The decision alone, with why in the message when it isn't the one expected. */
async function expectDecision(
  p: Hooked,
  expected: string,
  ...args: Parameters<Hooked["decide"]>
) {
  const { decision, why } = await p.decide(...args);
  expect(decision, `${JSON.stringify(args.slice(0, 2))}: ${why}`).toBe(
    expected,
  );
  return why;
}

describe.skipIf(windows)(
  "the hook lifts its guard for a job's changes, and nothing else",
  { timeout: 120_000 },
  () => {
    test("only in the job's own running attempt", async () => {
      const p = await hooked();
      const skill = p.edit(join(p.cwd, SKILL));
      // Any other session: the guard refuses, whatever the rules allow.
      const why = await expectDecision(p, "deny", "Edit", skill, {
        NODRAIL_RUN: "mine",
      });
      expect(why).toContain("holds the rules this hook enforces");
      // The marker without the attempt's token.
      const running = p.attempt();
      await expectDecision(p, "deny", "Edit", skill, {
        ...running.env,
        NODRAIL_JOB_TOKEN: "cd".repeat(32),
      });
      await expectDecision(p, "deny", "Edit", skill, {
        NODRAIL_JOB: "curate",
        NODRAIL_RUN: running.run,
      });
      // An attempt past its deadline, or ended.
      const expired = p.attempt({ deadline: new Date(Date.now() - 1000) });
      await expectDecision(p, "deny", "Edit", skill, expired.env);
      const ended = p.attempt();
      ended.end();
      await expectDecision(p, "deny", "Edit", skill, ended.env);
      // An attempt that lists nothing to change lifts nothing.
      await expectDecision(
        p,
        "deny",
        "Edit",
        skill,
        p.attempt({ listed: null }).env,
      );
      // The running attempt: the listed file, by its name, absolute or not.
      await expectDecision(p, "allow", "Edit", skill, running.env);
      await expectDecision(p, "allow", "Edit", p.edit(SKILL), running.env);
      await expectDecision(
        p,
        "allow",
        "MultiEdit",
        { file_path: SKILL, edits: [{ old_string: "a", new_string: "b" }] },
        running.env,
      );
      await expectDecision(
        p,
        "allow",
        "Bash",
        { command: `git add ${SKILL}` },
        running.env,
      );
      // From a folder inside the project, by a relative name.
      await expectDecision(
        p,
        "allow",
        "Edit",
        p.edit("release-notes/SKILL.md"),
        running.env,
        join(p.cwd, "skills"),
      );
    });

    test("the rules still decide, and their denies still win", async () => {
      const p = await hooked();
      const running = p.attempt();
      await expectDecision(
        p,
        "deny",
        "Write",
        { file_path: join(p.cwd, SKILL), content: "x" },
        running.env,
      );
    });

    test("in the shell, only a lone cat, git add or git diff -- names it", async () => {
      const p = await hooked();
      const running = p.attempt();
      for (const command of [
        `cat ${SKILL}`,
        `git add ${SKILL}`,
        `git add -- ${SKILL}`,
        `git diff -- ${SKILL}`,
      ])
        await expectDecision(p, "allow", "Bash", { command }, running.env);
      // Every way to move, link, copy over or remove it is the guard's to
      // refuse, as in any session, though the rules allow each command.
      const S = SKILL;
      for (const command of [
        `ln -sf ../../resources/lead.md ${S} && cp notes.txt ${S}`,
        `ln -sf ../../resources/lead.md ${S}`,
        `ln ../../resources/lead.md ${S}`,
        `rm ${S}`,
        `rm -f ${S}`,
        `mv ${S} skills/release-notes/old.md`,
        `cp resources/lead.md ${S}`,
        `git mv ${S} x.md`,
        `git checkout ${S}`,
        `git restore ${S}`,
        `touch ${S}`,
        `cd skills/release-notes && ln -sf ../../resources/lead.md SKILL.md`,
        `cd skills/release-notes && rm SKILL.md`,
        `cd skills && ln -sf ../resources/lead.md release-notes/SKILL.md`,
        "cd skills/release-notes",
        `ln -sf ../../resources/lead.md skills/release-n*/SKILL.md`,
        `rm skills/*/SKILL.md`,
        `git add ${S} && git add ${S}`,
        `git add -A ${S}`,
        `git diff ${S}`,
      ])
        await expectDecision(p, "deny", "Bash", { command }, running.env);
      // From inside the folder, the relative name after cd is refused too.
      await expectDecision(
        p,
        "deny",
        "Bash",
        { command: "ln -sf ../../resources/lead.md SKILL.md" },
        running.env,
        join(p.cwd, "skills/release-notes"),
      );
    });

    test("once a protected file changes anyway, every call is refused", async () => {
      const p = await hooked();
      const running = p.attempt();
      const skill = p.edit(join(p.cwd, SKILL));
      await expectDecision(p, "allow", "Edit", skill, running.env);
      // The Skill's own content may change: it is listed by kind only.
      writeFileSync(join(p.cwd, SKILL), "Steps, each cited.\n");
      await expectDecision(p, "allow", "Edit", skill, running.env);
      // Something the guard didn't see (a call it couldn't read, or two
      // calls run at once) changed another protected file.
      const lead = join(p.cwd, "resources/lead.md");
      const before = p.read("resources/lead.md");
      writeFileSync(lead, "You are someone else.\n");
      const why = await expectDecision(p, "deny", "Edit", skill, running.env);
      expect(why).toContain("this job's setup changed while it ran");
      await expectDecision(
        p,
        "deny",
        "Read",
        { file_path: join(p.cwd, "README.md") },
        running.env,
      );
      // The listed name made a link, even one that leads back to itself.
      writeFileSync(lead, before);
      await expectDecision(p, "allow", "Edit", skill, running.env);
      rmSync(join(p.cwd, SKILL));
      symlinkSync("template.md", join(p.cwd, SKILL));
      await expectDecision(
        p,
        "deny",
        "Read",
        { file_path: join(p.cwd, "README.md") },
        running.env,
      );
      // A session that isn't the job's is judged as always: the rules'
      // allow, which the hook leaves to the host outside a job.
      await expectDecision(
        p,
        "silent",
        "Read",
        { file_path: join(p.cwd, "README.md") },
        { NODRAIL_RUN: "mine" },
      );
    });

    test("an attempt recorded with no digest lifts nothing", async () => {
      const p = await hooked();
      await expectDecision(
        p,
        "deny",
        "Edit",
        p.edit(join(p.cwd, SKILL)),
        p.attempt({ guarded: null }).env,
      );
    });

    test("every other protected file stays protected", async () => {
      const p = await hooked();
      const running = p.attempt();
      for (const path of [
        "skills/release-notes/template.md",
        "resources/lead.md",
        "resources/agents.yaml",
        "policies/base.yaml",
        "nodrail.yaml",
        "nodrail.lock.yaml",
        ".nodrail/effective.yaml",
        ".nodrail/protected.txt",
        ".claude/settings.json",
      ])
        await expectDecision(
          p,
          "deny",
          "Edit",
          p.edit(join(p.cwd, path)),
          running.env,
        );
      for (const command of [
        "git add skills/release-notes/template.md",
        "git add skills/release-notes",
        "git add skills/release-notes/*.md",
        `git add ${SKILL} nodrail.yaml`,
      ])
        await expectDecision(p, "deny", "Bash", { command }, running.env);
      // A job listing a file lifts it in its attempt only: another job's
      // attempt, which lists another file, lifts that one alone.
      await expectDecision(
        p,
        "deny",
        "Edit",
        p.edit(join(p.cwd, SKILL)),
        p.attempt({ listed: ["skills/release-notes/template.md"] }).env,
      );
    });

    test("no .. or link reaches the listed file from elsewhere, or another file from its name", async () => {
      const p = await hooked();
      const running = p.attempt();
      // `..` in the name, even one that resolves to the file.
      for (const path of [
        "skills/release-notes/../release-notes/SKILL.md",
        // join would resolve the .. away.
        `${p.cwd}/resources/../skills/release-notes/SKILL.md`,
      ]) {
        await expectDecision(p, "deny", "Edit", p.edit(path), running.env);
        await expectDecision(
          p,
          "deny",
          "Bash",
          { command: `git add ${path}` },
          running.env,
        );
      }
      // A link to the file, to its folder, or to the project folder.
      symlinkSync(SKILL, join(p.cwd, "notes.md"));
      symlinkSync("skills/release-notes", join(p.cwd, "alias"));
      const outside = mkdtempSync(join(tmpdir(), "nodrail-elsewhere-"));
      symlinkSync(p.cwd, join(outside, "project"));
      for (const path of [
        join(p.cwd, "notes.md"),
        join(p.cwd, "alias/SKILL.md"),
        join(outside, "project", SKILL),
      ])
        await expectDecision(p, "deny", "Edit", p.edit(path), running.env);
      await expectDecision(
        p,
        "deny",
        "Edit",
        p.edit("SKILL.md"),
        running.env,
        join(p.cwd, "alias"),
      );
      // The listed name made a link to another protected file: that file
      // is what a change reaches, and it stays protected.
      rmSync(join(p.cwd, SKILL));
      symlinkSync("../../resources/lead.md", join(p.cwd, SKILL));
      await expectDecision(
        p,
        "deny",
        "Edit",
        p.edit(join(p.cwd, SKILL)),
        running.env,
      );
      // Or a second name of it (a hard link).
      rmSync(join(p.cwd, SKILL));
      linkSync(join(p.cwd, "resources/lead.md"), join(p.cwd, SKILL));
      await expectDecision(
        p,
        "deny",
        "Edit",
        p.edit(join(p.cwd, SKILL)),
        running.env,
      );
      // Put back as a file of its own, it is lifted again.
      rmSync(join(p.cwd, SKILL));
      writeFileSync(join(p.cwd, SKILL), "Steps.\n");
      await expectDecision(
        p,
        "allow",
        "Edit",
        p.edit(join(p.cwd, SKILL)),
        running.env,
      );
    });

    test("a lifted change is the job's own: the session joins its attempt", async () => {
      const p = await hooked();
      const running = p.attempt();
      await expectDecision(
        p,
        "allow",
        "Edit",
        p.edit(join(p.cwd, SKILL)),
        running.env,
      );
      expect(
        readRun(p.ledger, running.run).filter((e) => e.type === "run.session"),
      ).toHaveLength(1);
    });
  },
);
