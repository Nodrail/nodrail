import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  globMatches,
  locksFor,
  pathLockReason,
  runLimitReason,
} from "../src/coordination-rules.ts";
import { accessChecks } from "../src/hook-access.ts";
import { coordinationFor, touchedPaths } from "../src/hook-touches.ts";
import {
  isAccountable,
  limitsOf,
  pathLocksOf,
  policyDocument,
  runLimitsOf,
  type PolicyDocument,
} from "../src/policies.ts";
import { renderPolicies } from "../src/render.ts";
import { compilePolicies } from "../src/yaml.ts";

const compile = (text: string) =>
  compilePolicies([{ name: "rules.yaml", text }]);
const issues = (text: string) => {
  const result = compile(text);
  return result.ok ? [] : result.issues.map((issue) => issue.message);
};

const RULE = `- rule: Edit
  tool: files
  operation: file.edit
  resource: { kind: file, match: any }
  effect: allow
`;
const LEVEL = "- required_engine_version: 6\n";

describe("run limits and path locks in rule files", () => {
  test("compile to document version 5, and nothing else changes for files without them", () => {
    const result = compile(`${LEVEL}${RULE}- run_limit: Two runs at a time
  id: two-runs
  max_active_runs: 2
  across: project
- run_limit: Environment-wide
  max_active_runs: 5
  across: environment
- path_lock: Migrations one run at a time
  id: migrations
  title: Migrations
  exclusive_paths: ["apps/web/src/server/db/migrations/**"]
- path_lock: Off
  enabled: false
  exclusive_paths: ["x/**"]
`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { document } = result;
    expect(document.version).toBe(5);
    expect(runLimitsOf(document)).toEqual([
      { id: "two-runs", name: "Two runs at a time", max: 2, across: "project" },
      {
        id: "environment-wide",
        name: "Environment-wide",
        max: 5,
        across: "environment",
      },
    ]);
    expect(pathLocksOf(document)).toEqual([
      {
        id: "migrations",
        name: "Migrations",
        globs: ["apps/web/src/server/db/migrations/**"],
      },
    ]);
    expect(isAccountable(document)).toBe(true);
    expect(limitsOf(document)).toEqual([]);
    expect(policyDocument.safeParse(document).success).toBe(true);

    const plain = compile(`${LEVEL}${RULE}`);
    expect(plain.ok && plain.document).toMatchObject({ version: 1 });
    if (plain.ok) {
      expect(runLimitsOf(plain.document)).toEqual([]);
      expect(pathLocksOf(plain.document)).toEqual([]);
    }
  });

  test("a run limit defaults to the project", () => {
    const result = compile(`${LEVEL}- run_limit: One\n  max_active_runs: 1\n`);
    expect(result.ok && runLimitsOf(result.document)).toEqual([
      { id: "one", name: "One", max: 1, across: "project" },
    ]);
  });

  test.each([
    [
      "- run_limit: R\n  max_active_runs: 2\n",
      'Run limit "R" needs required_engine_version: 6 in this file, so older engines refuse it.',
    ],
    [`${LEVEL}- run_limit: R\n`, 'Run limit "R": needs max_active_runs.'],
    [
      `${LEVEL}- run_limit: R\n  max_active_runs: 0\n`,
      'Run limit "R": max_active_runs is a whole number from 1 to 1000.',
    ],
    [
      `${LEVEL}- run_limit: R\n  max_active_runs: 2.5\n`,
      'Run limit "R": max_active_runs is a whole number from 1 to 1000.',
    ],
    [
      `${LEVEL}- run_limit: R\n  id: Bad Id\n  max_active_runs: 2\n`,
      'Run limit "R": its id is lowercase letters, digits, _ and -.',
    ],
    [
      `${LEVEL}- path_lock: P\n`,
      'Path lock "P": needs exclusive_paths, a list of globs.',
    ],
    [
      `${LEVEL}- path_lock: P\n  exclusive_paths: ["../outside/**"]\n`,
      'Path lock "P": each glob is repository-relative, such as apps/web/src/server/db/migrations/**, with no leading /, no \\ and no . or .. folder.',
    ],
    [
      `${LEVEL}- path_lock: P\n  exclusive_paths: ["/etc/**"]\n`,
      'Path lock "P": each glob is repository-relative, such as apps/web/src/server/db/migrations/**, with no leading /, no \\ and no . or .. folder.',
    ],
    [
      `${LEVEL}- path_lock: P\n  id: Bad Id\n  exclusive_paths: ["a/**"]\n`,
      'Path lock "P": its id is lowercase letters, digits, _ and -.',
    ],
    [
      `${LEVEL}- path_lock: P\n  exclusive_paths: [${Array.from({ length: 21 }, (_, i) => `"a${i}"`).join(", ")}]\n`,
      'Path lock "P": exclusive_paths has 20 globs at most.',
    ],
    [
      `${LEVEL}${RULE}- run_limit: R\n  id: edit\n  max_active_runs: 2\n`,
      'Run limit "R": id edit is already used by a rule, gate, budget, run limit or path lock.',
    ],
    [
      `${LEVEL}- run_limit: R\n  id: same\n  max_active_runs: 2\n- path_lock: P\n  id: same\n  exclusive_paths: ["a/**"]\n`,
      'Path lock "P": id same is already used by a rule, gate, budget, run limit or path lock.',
    ],
    [
      `${LEVEL}- run_limit: R\n  max_active_runs: 2\n- run_limit: R\n  max_active_runs: 3\n`,
      'run_limit "R" is already defined at rules.yaml:2. Use override to change it.',
    ],
  ])("refuses %j", (text, message) => {
    expect(issues(text)).toContain(message);
  });

  test("a later file overrides a run limit's maximum", () => {
    const result = compilePolicies([
      {
        name: "a.yaml",
        text: `${LEVEL}- run_limit: R\n  max_active_runs: 2\n`,
      },
      {
        name: "b.yaml",
        text: `${LEVEL}- run_limit: R\n  max_active_runs: 4\n  override: { max_active_runs: replace }\n`,
      },
    ]);
    expect(result.ok && runLimitsOf(result.document)[0]?.max).toBe(4);
  });

  test("version 5 refuses a duplicate id and keeps version 4's checks", () => {
    const base = {
      version: 5,
      rules: [],
      gates: [],
      budgets: [],
      limits: [],
      receipts: {},
      evidence: {},
      run_limits: [{ id: "a", name: "A", max: 1, across: "project" }],
      path_locks: [{ id: "a", name: "B", globs: ["x/**"] }],
    };
    expect(policyDocument.safeParse(base).success).toBe(false);
    expect(
      policyDocument.safeParse({
        ...base,
        path_locks: [{ id: "b", name: "B", globs: ["x/**"] }],
      }).success,
    ).toBe(true);
    expect(
      policyDocument.safeParse({ ...base, path_locks: [], extra: [] }).success,
    ).toBe(false);
  });

  test("a version 5 policy is not rendered back to rule files", () => {
    const result = compile(`${LEVEL}- run_limit: R\n  max_active_runs: 2\n`);
    if (!result.ok) throw new Error("expected a document");
    expect(() => renderPolicies(result.document)).toThrow(/version 5/);
  });
});

describe("matching path globs", () => {
  test.each([
    ["db/migrations/**", "db/migrations/1.sql", true],
    ["db/migrations/**", "db/migrations/a/b/1.sql", true],
    ["db/migrations/**", "db/other/1.sql", false],
    ["db/*.sql", "db/1.sql", true],
    ["db/*.sql", "db/a/1.sql", false],
    ["**/schema.prisma", "apps/api/schema.prisma", true],
    ["src/{a,b}/*.ts", "src/b/x.ts", true],
    ["src/{a,b}/*.ts", "src/c/x.ts", false],
    ["Docs/*", "docs/x", false],
    ["file-?.md", "file-1.md", true],
    ["x/**", "", false],
  ])("%s against %s", (glob, path, expected) => {
    expect(globMatches(glob, path)).toBe(expected);
  });

  test("locks are found by any of their globs", () => {
    const locks = [
      { id: "db", name: "DB", globs: ["db/**", "schema/*.sql"] },
      { id: "web", name: "Web", globs: ["web/**"] },
    ];
    expect(locksFor(locks, ["schema/a.sql", "README.md"])).toEqual([locks[0]]);
    expect(locksFor(locks, ["README.md"])).toEqual([]);
  });

  test("reasons name the limit or the holding run", () => {
    expect(
      runLimitReason({ id: "r", max: 1, active: 1, across: "environment" }),
    ).toContain("1 of 1 runs are active in environment");
    expect(pathLockReason({ id: "db", holder: null })).toContain(
      "held by another active run",
    );
  });
});

describe("the paths a call changes", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0))
      rmSync(root, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });
  const repository = () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "nodrail-touch-")));
    roots.push(root);
    spawnSync("git", ["init", "-q"], { cwd: root });
    return root;
  };

  test("are repository-relative, for every file-changing tool, and outside paths are left out", () => {
    const root = repository();
    mkdirSync(join(root, "src"));
    const event = (tool_name: string, tool_input: object) => ({
      tool_name,
      tool_input,
      cwd: join(root, "src"),
    });
    expect(touchedPaths(event("Write", { file_path: "a.ts" }))).toEqual([
      "src/a.ts",
    ]);
    expect(
      touchedPaths(event("MultiEdit", { file_path: join(root, "b.ts") })),
    ).toEqual(["b.ts"]);
    expect(
      touchedPaths(event("NotebookEdit", { notebook_path: "../n.ipynb" })),
    ).toEqual(["n.ipynb"]);
    expect(
      touchedPaths(
        event("apply_patch", {
          command:
            "*** Begin Patch\n*** Add File: x.ts\n+a\n*** Update File: ../y.ts\n*** Move to: ../z.ts\n*** Delete File: /etc/passwd\n*** End Patch",
        }),
      ),
    ).toEqual(["src/x.ts", "y.ts", "z.ts"]);
    expect(touchedPaths(event("Edit", { file_path: "/etc/hosts" }))).toEqual(
      [],
    );
    expect(touchedPaths(event("Edit", {}))).toEqual([]);
    expect(touchedPaths(event("apply_patch", {}))).toEqual([]);
    expect(touchedPaths(event("Read", { file_path: "a.ts" }))).toBeNull();
    expect(touchedPaths({ tool_name: "Edit" })).toBeNull();
    expect(
      touchedPaths({ tool_name: "Edit", tool_input: { file_path: "a.ts" } }),
    ).toEqual([]);
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "nodrail-none-")));
    roots.push(outside);
    expect(
      touchedPaths({
        tool_name: "Edit",
        tool_input: { file_path: "a.ts" },
        cwd: outside,
      }),
    ).toEqual([]);
  });

  test("only file changes in PreToolUse are coordinated", async () => {
    const document = compile(
      `${LEVEL}- path_lock: P\n  exclusive_paths: ["**"]\n`,
    );
    if (!document.ok) throw new Error("expected a document");
    const stdin = (fields: object) => JSON.stringify(fields);
    const input = {
      document: document.document,
      target: null,
      env: {},
    };
    expect(
      await coordinationFor(stdin({ hook_event_name: "PostToolUse" }), input),
    ).toEqual({});
    expect(await coordinationFor("{", input)).toEqual({});
    const plain: PolicyDocument = { version: 1, rules: [] };
    expect(
      await coordinationFor(
        stdin({ hook_event_name: "PreToolUse", tool_name: "Edit" }),
        { ...input, document: plain },
      ),
    ).toEqual({});
  });

  test("without a session or a run, a lock can't be asked for, so the change is denied", async () => {
    const root = repository();
    const document = compile(
      `${LEVEL}- path_lock: P\n  id: p\n  exclusive_paths: ["**"]\n`,
    );
    if (!document.ok) throw new Error("expected a document");
    const send = vi.fn();
    const answer = await coordinationFor(
      JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: { file_path: "a.ts" },
        cwd: root,
      }),
      {
        document: document.document,
        target: {
          url: "http://127.0.0.1:9",
          token: "t",
          workspaceRevision: "a".repeat(64),
          fetch: send,
        },
        env: {},
      },
    );
    expect(answer.refusal).toContain("could not confirm this run's path locks");
    expect(send).not.toHaveBeenCalled();
  });

  test("an answer that leaves out a lock asked for denies", async () => {
    const root = repository();
    const document = compile(
      `${LEVEL}- path_lock: P\n  id: p\n  exclusive_paths: ["**"]\n`,
    );
    if (!document.ok) throw new Error("expected a document");
    const answer = await coordinationFor(
      JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: { file_path: "a.ts" },
        cwd: root,
        session_id: "s",
      }),
      {
        document: document.document,
        target: {
          url: "http://127.0.0.1:9",
          token: "t",
          workspaceRevision: "a".repeat(64),
          fetch: async () => Response.json({ locks: [] }),
        },
        env: { NODRAIL_RUN: "r" },
      },
    );
    expect(answer.refusal).toContain("could not confirm");
  });
});

describe("the access check's run and session", () => {
  const settings = {
    decide: "cloud",
    enforce: "on",
    url: "https://nodrail.example",
    lock: "../nodrail.lock.yaml",
    workspace: "test",
    environment: "dev",
    project_id: "63ae0d29-ab7d-4487-83d0-1780ba28441a",
    policy_digest: "a".repeat(64),
    workspace_revision: "b".repeat(64),
  } as const;

  const queried = async (stdin: string, env: Record<string, string> = {}) => {
    let query = new URLSearchParams();
    await accessChecks(
      {
        url: settings.url,
        token: "t",
        workspaceRevision: settings.workspace_revision,
        fetch: async (url) => {
          query = new URL(url as string).searchParams;
          return Response.json({
            agent: "a",
            paused: false,
            workspace: "test",
            environment: "dev",
            project_id: null,
          });
        },
      },
      settings,
      "entry",
      { host: "claude-code", env },
    )(stdin);
    return query;
  };

  test("are sent with the event as digests of the session, never the id", async () => {
    const query = await queried(
      JSON.stringify({
        session_id: "secret-session",
        cwd: tmpdir(),
        hook_event_name: "SubagentStart",
      }),
      { NODRAIL_RUN: "feat/x" },
    );
    expect(query.get("run")).toBe("feat/x");
    expect(query.get("session")).toBe(
      createHash("sha256").update("secret-session").digest("hex").slice(0, 32),
    );
    expect(query.get("event")).toBe("SubagentStart");
    expect([...query.values()].join(" ")).not.toContain("secret-session");
  });

  test("are left out without a session, a folder or a run, and an unknown event isn't named", async () => {
    expect((await queried(JSON.stringify({ cwd: tmpdir() }))).has("run")).toBe(
      false,
    );
    expect(
      (await queried(JSON.stringify({ session_id: "s" }))).has("session"),
    ).toBe(false);
    const other = await queried(
      JSON.stringify({
        session_id: "s",
        cwd: tmpdir(),
        hook_event_name: "Notification",
      }),
      { NODRAIL_RUN: "r" },
    );
    expect(other.get("run")).toBe("r");
    expect(other.has("event")).toBe(false);
  });
});
