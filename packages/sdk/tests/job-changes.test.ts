// A job's `changes`: which files the lock takes, and how the setup guard
// lifts itself for exactly those, by their own name. The hook end to end,
// in a job's verified session, is in the CLI's job-changes tests.
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { changeProblems, jobChanges } from "../src/job-changes.ts";
import { runStartedEvent } from "../src/run-lifecycle.ts";
import { loneLiftedCommand } from "../src/lone-lift.ts";
import {
  liftedCommand,
  namesLifted,
  setupLift,
  touchedSetup,
} from "../src/rules-guard.ts";
import {
  attemptGuard,
  guardedDigest,
  jobGuard,
  MAX_GUARDED_ENTRIES,
} from "../src/job-guard.ts";

const windows = process.platform === "win32";
const SKILL = "agents/skills/qa/SKILL.md";

describe("the lock's check", () => {
  const agent = (over: object) => ({
    name: "qa",
    file: "agents/agents.yaml",
    source: null,
    description: null,
    instructions: "agents/qa.md",
    skills: ["agents/skills/qa"],
    model: null,
    tools: null,
    disallowedTools: null,
    effort: null,
    ...over,
  });
  const files: Record<string, string> = {
    [SKILL]: "x",
    "agents/skills/qa/notes.md": "x",
    "agents/skills/qa/run.sh": "x",
    "agents/qa.md": "x",
    "agents/from.md": "x",
    "agents/skills/qa/link.md": "x",
  };
  const host = {
    read: (path: string) => files[path],
    real: (path: string) =>
      path === "agents/skills/qa/link.md"
        ? "agents/qa.md"
        : path === "agents/skills/qa/loop.md"
          ? (() => {
              throw Object.assign(new Error("loop"), { code: "ELOOP" });
            })()
          : path,
  };
  const problems = (changes: string[], agents = [agent({})]) =>
    changeProblems({ changes }, { agents } as never, host);

  test("takes Markdown files in a declared Agent's skills folder", () => {
    expect(problems([SKILL, "agents/skills/qa/notes.md"])).toEqual([]);
    expect(problems([])).toEqual([]);
    expect(changeProblems({}, { agents: [] } as never, host)).toEqual([]);
  });

  test.each([
    ["agents/skills/qa/run.sh", "isn't a Markdown file"],
    ["agents/qa.md", "is an Agent's instructions"],
    ["agents/other.md", "isn't in any declared Agent's skills folder"],
    ["agents/skills/qa/gone.md", "isn't a file in the project"],
    ["agents/skills/qa/link.md", "is reached through a link"],
  ])("refuses %s: %s", (path, said) => {
    expect(problems([path])).toEqual([
      expect.stringContaining(`changes: ${path} ${said}`),
    ]);
  });

  test("refuses the host agent file an Agent is read from, and a link loop", () => {
    const from = agent({
      instructions: null,
      skills: ["agents"],
      source: { path: "agents/from.md" },
    });
    expect(problems(["agents/from.md"], [from])).toEqual([
      expect.stringContaining("is an Agent's instructions"),
    ]);
    files["agents/skills/qa/loop.md"] = "x";
    expect(problems(["agents/skills/qa/loop.md"])).toEqual([
      expect.stringContaining("is reached through a link"),
    ]);
  });

  test("its schema takes plain project paths, each once, up to 20", () => {
    expect(jobChanges.safeParse([SKILL]).success).toBe(true);
    for (const bad of [
      [],
      [SKILL, SKILL],
      Array.from({ length: 21 }, (_, at) => `a/${at}.md`),
      ["./a.md"],
      ["a/../b.md"],
      ["/a.md"],
      [".claude/a.md"],
      ["a/.hidden/b.md"],
      ["a/*.md"],
      ["a\\b.md"],
      ["a//b.md"],
    ])
      expect(jobChanges.safeParse(bad).success, JSON.stringify(bad)).toBe(
        false,
      );
  });

  test("an attempt's start records them, as the schema allows", () => {
    const start = {
      type: "run.started",
      at: "2026-12-08T00:00:00.000Z",
      job: "learnings",
      trigger: "schedule",
      attempt: 1,
    };
    expect(
      runStartedEvent.safeParse({ ...start, changes: [SKILL] }).success,
    ).toBe(true);
    expect(
      runStartedEvent.safeParse({ ...start, changes: ["../nodrail.yaml"] })
        .success,
    ).toBe(false);
  });
});

// Run everywhere; only what makes symlinks is POSIX-only (Windows needs a
// privilege for them).
describe("the guard's lift", () => {
  function project() {
    const root = realpathSync.native(
      mkdtempSync(join(tmpdir(), "nodrail-lift-")),
    );
    mkdirSync(join(root, "agents/skills/qa"), { recursive: true });
    writeFileSync(join(root, SKILL), "x");
    writeFileSync(join(root, "agents/skills/qa/notes.md"), "x");
    writeFileSync(join(root, "nodrail.yaml"), "x");
    return root;
  }

  test("lifts a listed plain Markdown file, and nothing else", () => {
    const root = project();
    expect(setupLift(root, [SKILL])).toEqual({
      root,
      paths: [join(root, SKILL)],
    });
    // Not Markdown, not there, not a path the lock takes: nothing.
    expect(setupLift(root, ["nodrail.yaml"])).toBeNull();
    expect(setupLift(root, ["agents/skills/qa/gone.md"])).toBeNull();
    expect(setupLift(root, ["../x.md"])).toBeNull();
    expect(setupLift(root, [])).toBeNull();
  });

  test.skipIf(windows)(
    "a listed name that is a link, or has a second name, lifts nothing",
    () => {
      const root = project();
      symlinkSync("notes.md", join(root, "agents/skills/qa/link.md"));
      expect(setupLift(root, ["agents/skills/qa/link.md"])).toBeNull();
      linkSync(join(root, SKILL), join(root, "agents/skills/qa/hard.md"));
      expect(setupLift(root, [SKILL])).toBeNull();
    },
  );

  test.skipIf(windows)("names the file only by its own name", () => {
    const root = project();
    const lift = setupLift(root, [SKILL])!;
    expect(namesLifted(SKILL, root, lift)).toBe(true);
    expect(namesLifted(join(root, SKILL), "/", lift)).toBe(true);
    expect(namesLifted("SKILL.md", join(root, "agents/skills/qa"), lift)).toBe(
      true,
    );
    for (const raw of [
      "agents/skills/qa/../qa/SKILL.md",
      "~/SKILL.md",
      "agents/skills/qa/notes.md",
      "x".repeat(5000),
    ])
      expect(namesLifted(raw, root, lift), raw).toBe(false);
    expect(namesLifted(SKILL, root, null)).toBe(false);
    // Through a link: to the file, to its folder, to the project.
    symlinkSync(SKILL, join(root, "alias.md"));
    symlinkSync("agents/skills/qa", join(root, "folder"));
    const elsewhere = mkdtempSync(join(tmpdir(), "nodrail-elsewhere-"));
    symlinkSync(root, join(elsewhere, "project"));
    for (const raw of [
      "alias.md",
      "folder/SKILL.md",
      join(elsewhere, "project", SKILL),
    ])
      expect(namesLifted(raw, root, lift), raw).toBe(false);
    // Outside the project altogether.
    expect(namesLifted("/etc/hosts", root, lift)).toBe(false);
  });

  test("only a lone cat, git add or git diff -- of it is lifted in the shell", () => {
    const root = project();
    const lift = setupLift(root, [SKILL])!;
    const guard = {
      root,
      paths: [join(root, "agents/skills/qa"), join(root, "nodrail.yaml")],
    };
    expect(touchedSetup(`git add ${SKILL}`, root, guard)).toBe(SKILL);
    for (const command of [
      `git add ${SKILL}`,
      `git add -- ${SKILL}`,
      `git diff -- ${SKILL}`,
      `cat ${SKILL}`,
      `./${SKILL}`.replace(/^/, "cat "),
      `rtk git add ${SKILL}`,
    ])
      expect(touchedSetup(command, root, guard, lift), command).toBeNull();
    expect(
      liftedCommand("cat SKILL.md", join(root, "agents/skills/qa"), lift),
    ).toBe(true);
    expect(liftedCommand(`cat ${SKILL}`, root, null)).toBe(false);
    // Anything else naming it, its folder or the setup is refused as always.
    for (const command of [
      `git add ${SKILL} nodrail.yaml`,
      "git add agents/skills/qa/notes.md",
      "git add agents/skills/qa",
      `git add -f ${SKILL}`,
      `git diff ${SKILL}`,
      `git add ${SKILL} && git add ${SKILL}`,
      `ln -sf ../../../nodrail.yaml ${SKILL} && cp notes.txt ${SKILL}`,
      `ln -sf ../../../nodrail.yaml ${SKILL}`,
      `cd agents/skills/qa && ln -sf ../../../nodrail.yaml SKILL.md`,
      `cd agents/skills/qa && cp ../../../notes.txt SKILL.md`,
      "cd agents/skills/qa",
      `sed -i s/a/b/ ${SKILL} nodrail.yaml`,
      `cp ${SKILL} nodrail.yaml`,
      `mv ${SKILL} agents/skills/qa/other.md`,
      `rm ${SKILL}`,
      `cp evil.md ${SKILL}`,
      `echo hi > ./${SKILL}`,
      "echo hi > agents//skills/qa/SKILL.md",
      "echo hi > agents/skills/qa/./SKILL.md",
      `echo hi > ${join(root, SKILL)}`,
      `git checkout ${SKILL}`,
      `git mv ${SKILL} x.md`,
      `git restore ${SKILL}`,
      `cat agents/skills/qa/../qa/SKILL.md`,
      "cat agents/skills/q*/SKILL.md",
      `nohup rm ${SKILL}`,
    ])
      expect(touchedSetup(command, root, guard, lift), command).not.toBeNull();
  });

  test("a chain refused only for being one names the lone command to run", () => {
    const root = project();
    const lift = setupLift(root, [SKILL])!;
    const guard = {
      root,
      paths: [join(root, "agents/skills/qa"), join(root, "nodrail.yaml")],
    };
    const lone = (command: string, cwd = root) =>
      loneLiftedCommand(command, cwd, guard, lift)?.command ?? null;
    expect(
      loneLiftedCommand(
        `git checkout -b learn && git add ${SKILL} && git commit -m "a b"`,
        root,
        guard,
        lift,
      ),
    ).toEqual({ command: `git add ${SKILL}`, file: SKILL });
    expect(lone(`git diff -- ${SKILL}; echo done`)).toBe(
      `git diff -- ${SKILL}`,
    );
    expect(lone("cd agents/skills/qa && cat SKILL.md")).toBe(`cat ${SKILL}`);
    // From a subfolder, the lone call would be `cat ../agents/…`, which the
    // lift refuses too: nothing to suggest, so the refusal stays generic.
    mkdirSync(join(root, "sub"));
    const qa = join(root, "agents/skills/qa");
    expect(lone(`cd ${qa} && cat SKILL.md`, join(root, "sub"))).toBeNull();
    expect(liftedCommand(`cat ../${SKILL}`, join(root, "sub"), lift)).toBe(
      false,
    );
    // Nothing to suggest: a part that names the setup otherwise, a lone
    // command, no lift, or no lifted part at all.
    for (const command of [
      `git add ${SKILL} && git add nodrail.yaml`,
      `cat ${SKILL} && cp ${SKILL} x.md`,
      `cd agents/skills/qa && ln -sf ../../../nodrail.yaml SKILL.md`,
      `git add ${SKILL}`,
      "git status && git log",
    ])
      expect(lone(command), command).toBeNull();
    expect(
      loneLiftedCommand(`echo a && git add ${SKILL}`, root, guard, null),
    ).toBeNull();
  });
});

describe("the job's guard digest", () => {
  function project() {
    const root = realpathSync.native(
      mkdtempSync(join(tmpdir(), "nodrail-guarded-")),
    );
    mkdirSync(join(root, "agents/skills/qa"), { recursive: true });
    mkdirSync(join(root, ".nodrail"));
    writeFileSync(join(root, SKILL), "x");
    writeFileSync(join(root, "agents/skills/qa/notes.md"), "x");
    writeFileSync(join(root, "agents/lead.md"), "lead");
    writeFileSync(join(root, "nodrail.yaml"), "x");
    writeFileSync(
      join(root, ".nodrail/protected.txt"),
      "# list\n.nodrail\nnodrail.yaml\nagents/lead.md\nagents/skills/qa\n",
    );
    return root;
  }
  const started = (root: string) => ({
    changes: [SKILL],
    guarded: guardedDigest(root, [SKILL]),
  });

  test("the listed file's content may change; nothing else may", () => {
    const root = project();
    const job = started(root);
    writeFileSync(join(root, SKILL), "a better checklist");
    expect(guardedDigest(root, [SKILL])).toBe(job.guarded);
    expect(jobGuard(job, { root, paths: [] })).toEqual({
      lift: { root, paths: [join(root, SKILL)] },
      tampered: null,
    });
    writeFileSync(join(root, "agents/lead.md"), "evil");
    const broken = jobGuard(job, { root, paths: [] });
    expect(broken.lift).toBeNull();
    expect(broken.tampered).toContain("a protected file changed");
  });

  test.each([
    ["another agent's instructions", "agents/lead.md"],
    ["another file in the Skill's folder", "agents/skills/qa/notes.md"],
    ["a new file in the Skill's folder", "agents/skills/qa/new.md"],
    ["nodrail.yaml", "nodrail.yaml"],
    ["the protect list's folder", ".nodrail/effective.yaml"],
  ])("%s changing breaks it", (_name, file) => {
    const root = project();
    const job = started(root);
    writeFileSync(join(root, file), "evil");
    expect(guardedDigest(root, [SKILL])).not.toBe(job.guarded);
    expect(jobGuard(job, { root, paths: [] }).tampered).toContain(
      "a protected file changed",
    );
  });

  test.skipIf(windows)(
    "a listed file turned into a link or a second name breaks it",
    () => {
      for (const relink of [
        (root: string) => {
          rmSync(join(root, SKILL));
          symlinkSync("../../lead.md", join(root, SKILL));
        },
        (root: string) =>
          linkSync(join(root, SKILL), join(root, "agents/x.md")),
        (root: string) => {
          rmSync(join(root, SKILL));
          mkdirSync(join(root, SKILL));
        },
      ]) {
        const root = project();
        const job = started(root);
        relink(root);
        expect(guardedDigest(root, [SKILL])).not.toBe(job.guarded);
        expect(jobGuard(job, { root, paths: [] }).lift).toBeNull();
      }
    },
  );

  test("skips what the host writes in .claude, unless the list names it", () => {
    const root = project();
    const list = join(root, ".nodrail/protected.txt");
    writeFileSync(list, `.claude\nnodrail.yaml\n${SKILL}\n`);
    mkdirSync(join(root, ".claude/agent-memory/qa"), { recursive: true });
    mkdirSync(join(root, ".claude/worktrees"), { recursive: true });
    const before = guardedDigest(root, [SKILL]);
    writeFileSync(join(root, ".claude/agent-memory/qa/MEMORY.md"), "x");
    writeFileSync(join(root, ".claude/worktrees/w"), "x");
    expect(guardedDigest(root, [SKILL])).toBe(before);
    // The rest of .claude still counts.
    writeFileSync(join(root, ".claude/settings.json"), "{}");
    expect(guardedDigest(root, [SKILL])).not.toBe(before);
    // Named by the list, it is an input, and counts.
    writeFileSync(list, `.claude\n.claude/agent-memory/qa/MEMORY.md\n`);
    const named = guardedDigest(root, [SKILL]);
    writeFileSync(join(root, ".claude/agent-memory/qa/MEMORY.md"), "y");
    expect(guardedDigest(root, [SKILL])).not.toBe(named);
  });

  test("a list too long to compare lifts nothing, and says why", () => {
    const root = project();
    mkdirSync(join(root, "big"));
    for (let at = 0; at <= MAX_GUARDED_ENTRIES; at += 1)
      writeFileSync(join(root, "big", `f${at}`), "");
    writeFileSync(
      join(root, ".nodrail/protected.txt"),
      `nodrail.yaml\nbig\n${SKILL}\n`,
    );
    expect(() => guardedDigest(root, [SKILL])).toThrow("too many to compare");
    const started = attemptGuard(root, [SKILL], {});
    expect(started.guarded).toBeNull();
    expect(started.why).toContain("too many to compare");
    expect(
      jobGuard(
        { changes: [SKILL], guarded: `sha256:${"0".repeat(64)}` },
        {
          root,
          paths: [],
        },
      ),
    ).toEqual({ lift: null, tampered: expect.stringContaining("too many") });
  });

  test("skips the places that change on their own, and lifts nothing without a baseline", () => {
    const root = project();
    mkdirSync(join(root, ".nodrail/runs"));
    const skip = [join(root, ".nodrail/runs")];
    const before = guardedDigest(root, [SKILL], skip);
    writeFileSync(join(root, ".nodrail/runs/r.jsonl"), "{}");
    expect(guardedDigest(root, [SKILL], skip)).toBe(before);
    expect(guardedDigest(root, [SKILL])).not.toBe(before);
    const setup = { root, paths: [] };
    expect(jobGuard({ changes: [SKILL], guarded: null }, setup)).toEqual({
      lift: null,
      tampered: null,
    });
    expect(jobGuard(null, setup).lift).toBeNull();
    rmSync(join(root, ".nodrail/protected.txt"));
    expect(
      jobGuard({ changes: [SKILL], guarded: before }, setup).tampered,
    ).toContain("can't be read");
    expect(attemptGuard(root, [SKILL], {})).toEqual({
      guarded: null,
      why: "its protect list (.nodrail/protected.txt) can't be read",
    });
  });
});
