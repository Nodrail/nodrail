// `nodrail outcome submit` against a scripted git history: PRs merged with
// a merge commit, merged and then reverted, changed while merging and then
// churned, squash merged (its head only on the remote's pull ref), rebase
// merged, reverted and put back, and one whose churn window is still open.
// GitHub's API and Actions' OIDC endpoint are stood in for; git is real.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SUBMIT_EXIT } from "../src/commands/ci-submit.ts";
import { batches } from "../src/commands/outcome.ts";
import { computeOutcomes, type Outcome } from "../src/outcomes/compute.ts";
import { gitIn } from "../src/outcomes/git.ts";
import { githubPulls, type Pull } from "../src/outcomes/pulls.ts";
import { fakeIo } from "./support/fake-io.ts";

const DAY = 86_400_000;
/** Whole seconds, as git keeps commit times. */
const NOW = Math.floor(Date.now() / 1000) * 1000;
const WORKSPACE = "6d1c2f0a-1111-4111-8111-111111111111";
const API = "https://api.github.test";
/** Words only commit messages carry: none may be sent. */
const MESSAGE_WORDS = "Quarterly-secret-plan";

const iso = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();
const lines = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, at) => `${prefix} ${at + 1}`).join("\n") +
  "\n";

/** Git in `cwd`, its commits dated `daysAgo`. */
function gitAt(cwd: string, daysAgo: number, ...args: string[]) {
  const date = iso(daysAgo);
  const result = spawnSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", ...args],
    {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
      },
    },
  );
  if (result.status !== 0)
    throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

type History = {
  root: string;
  /** A fresh clone of the remote, as actions/checkout with fetch-depth 0 makes. */
  ci: string;
  pulls: Map<string, Pull[]>;
  expected: Record<number, Partial<Outcome>>;
};

/** Writes files in `work` and commits them on the current branch. */
function commit(
  work: string,
  daysAgo: number,
  files: Record<string, string>,
  message: string,
) {
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(work, name), text);
  gitAt(work, daysAgo, "add", "-A");
  gitAt(work, daysAgo, "commit", "-q", "-m", message);
  return gitAt(work, daysAgo, "rev-parse", "HEAD");
}

/** A PR branch off main with one commit, pushed to the remote's pull ref. */
function branch(
  work: string,
  pr: number,
  name: string,
  daysAgo: number,
  files: Record<string, string>,
) {
  gitAt(work, daysAgo, "checkout", "-q", "-b", name, "main");
  const head = commit(work, daysAgo, files, `${MESSAGE_WORDS} for #${pr}`);
  gitAt(work, daysAgo, "push", "-q", "origin", `${head}:refs/pull/${pr}/head`);
  gitAt(work, daysAgo, "checkout", "-q", "main");
  return head;
}

function script(): History {
  const root = mkdtempSync(join(tmpdir(), "nodrail-outcomes-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  gitAt(root, 40, "init", "-q", "--bare", "-b", "main", origin);
  gitAt(root, 40, "clone", "-q", origin, work);
  gitAt(work, 40, "checkout", "-q", "-b", "main");
  commit(work, 40, { "base.txt": lines("base", 10) }, "start");

  const pulls = new Map<string, Pull[]>();
  const pull = (
    number: number,
    name: string,
    head: string,
    merge: string,
    daysAgo: number,
    ...also: string[]
  ) => {
    const each: Pull = {
      number,
      mergedAt: iso(daysAgo),
      mergeSha: merge,
      headRef: name,
      headSha: head,
      baseRef: "main",
    };
    for (const sha of [merge, ...also]) pulls.set(sha, [each]);
  };
  const mergeNoFf = (name: string, daysAgo: number, pr: number) => {
    gitAt(work, daysAgo, "merge", "-q", "--no-ff", "-m", `Merge #${pr}`, name);
    return gitAt(work, daysAgo, "rev-parse", "HEAD");
  };

  // #1: merged as written; nothing changes it again.
  const head1 = branch(work, 1, "feat-merged", 29, { "x.txt": lines("x", 20) });
  pull(1, "feat-merged", head1, mergeNoFf("feat-merged", 28, 1), 28);

  // #2: merged, then reverted.
  const head2 = branch(work, 2, "feat-reverted", 27, {
    "y.txt": lines("y", 10),
  });
  const merge2 = mergeNoFf("feat-reverted", 26, 2);
  pull(2, "feat-reverted", head2, merge2, 26);
  gitAt(work, 25, "revert", "-m", "1", "--no-edit", merge2);

  // #3: changed while merging, then 6 of its 10 lines rewritten within 7
  // days; 2 more after the window, which don't count.
  const head3 = branch(work, 3, "feat-churned", 24, {
    "z.txt": lines("z", 10),
  });
  gitAt(work, 23, "merge", "-q", "--no-ff", "--no-commit", "feat-churned");
  const merge3 = commit(
    work,
    23,
    { "z.txt": lines("z", 10).replace("z 1\n", "z one\n") },
    "Merge #3",
  );
  pull(3, "feat-churned", head3, merge3, 23);
  const churned = lines("z", 10)
    .replace("z 1\n", "z one\n")
    .replace(/z ([2-7])\n/g, "zz $1\n");
  commit(work, 20, { "z.txt": churned }, "rework z");
  commit(
    work,
    15,
    { "z.txt": churned.replace(/z ([89])\n/g, "zzz $1\n") },
    "later",
  );

  // #4: squash merged; its head is only on the remote's pull ref.
  const head4 = branch(work, 4, "feat-squash", 12, { "w.txt": lines("w", 4) });
  gitAt(work, 11, "merge", "-q", "--squash", "feat-squash");
  const merge4 = commit(work, 11, {}, "Squash #4");
  pull(4, "feat-squash", head4, merge4, 11);
  gitAt(work, 11, "branch", "-q", "-D", "feat-squash");

  // #5: rebase merged: two commits land; the last is its merge commit.
  gitAt(work, 10, "checkout", "-q", "-b", "feat-rebase", "main");
  const first5 = commit(work, 10, { "v.txt": lines("v", 3) }, "v one");
  const head5 = commit(work, 10, { "v.txt": lines("v", 5) }, "v two");
  gitAt(work, 10, "push", "-q", "origin", `${head5}:refs/pull/5/head`);
  gitAt(work, 10, "checkout", "-q", "main");
  gitAt(work, 9, "cherry-pick", first5);
  const landed5 = gitAt(work, 9, "rev-parse", "HEAD");
  gitAt(work, 9, "cherry-pick", head5);
  const merge5 = gitAt(work, 9, "rev-parse", "HEAD");
  pull(5, "feat-rebase", head5, merge5, 9, landed5);

  // #7: reverted, then the revert reverted: it stands.
  const head7 = branch(work, 7, "feat-reapplied", 7, {
    "u.txt": lines("u", 2),
  });
  const merge7 = mergeNoFf("feat-reapplied", 6.5, 7);
  pull(7, "feat-reapplied", head7, merge7, 6.5);
  gitAt(work, 6, "revert", "-m", "1", "--no-edit", merge7);
  const revert7 = gitAt(work, 6, "rev-parse", "HEAD");
  gitAt(work, 5.5, "revert", "--no-edit", revert7);

  // #6: merged two days ago; its churn window is still open.
  const head6 = branch(work, 6, "feat-recent", 3, { "t.txt": lines("t", 3) });
  pull(6, "feat-recent", head6, mergeNoFf("feat-recent", 2, 6), 2);

  gitAt(work, 1, "push", "-q", "origin", "main");
  const ci = join(root, "ci");
  // Over a URL, so only what the remote's branches reach is copied.
  gitAt(root, 1, "clone", "-q", `file://${origin}`, ci);
  return {
    root,
    ci,
    pulls,
    expected: {
      1: {
        head_branch: "feat-merged",
        merged_unmodified: true,
        reverted: false,
        lines_added: 20,
        lines_removed: 0,
        churned_lines: 0,
      },
      2: {
        merged_unmodified: true,
        reverted: true,
        reverted_at: iso(25),
        lines_added: 10,
        churned_lines: 10,
      },
      3: { merged_unmodified: false, lines_added: 10, churned_lines: 6 },
      4: { merged_unmodified: true, lines_added: 4, churned_lines: 0 },
      5: { merged_unmodified: true, lines_added: 5, churned_lines: 0 },
      6: { merged_unmodified: true, lines_added: 3, churned_lines: null },
      7: { reverted: false, reverted_at: null, lines_added: 2 },
    },
  };
}

let history: History;
beforeAll(() => {
  history = script();
});
afterAll(() => rmSync(history.root, { recursive: true, force: true }));

const pullsFor = async (sha: string) => history.pulls.get(sha) ?? [];

/** The counts in `cwd` (the CI clone unless said), as the command takes them. */
function compute(
  overrides: Partial<Parameters<typeof computeOutcomes>[0]> = {},
  cwd = history.ci,
) {
  const git = gitIn(cwd);
  return computeOutcomes({
    git,
    rev: "origin/main",
    branch: "main",
    since: new Date(NOW - 30 * DAY),
    churnDays: 7,
    now: new Date(NOW),
    pullsFor,
    fetchHead: (pr) =>
      git.tryRun([
        "fetch",
        "--no-tags",
        "--quiet",
        "origin",
        `+refs/pull/${pr}/head:refs/nodrail/pull/${pr}`,
      ]),
    ...overrides,
  });
}

const byNumber = (outcomes: Outcome[]) =>
  Object.fromEntries(outcomes.map((o) => [o.pr_number, o]));

describe("the counts, from git", () => {
  test("merged unmodified, reverted, lines and churn for each kind of merge", async () => {
    const { outcomes, skipped } = await compute();
    expect(skipped).toEqual([]);
    expect(outcomes.map((o) => o.pr_number)).toEqual([1, 2, 3, 4, 5, 7, 6]);
    const got = byNumber(outcomes);
    for (const [pr, expected] of Object.entries(history.expected))
      expect(got[pr], `PR #${pr}`).toMatchObject(
        Object.fromEntries(
          Object.entries(expected).filter(([, value]) => value !== undefined),
        ),
      );
    for (const o of outcomes) {
      expect(o.merge_sha).toMatch(/^[0-9a-f]{40}$/);
      expect(o.base_branch).toBe("main");
      expect(o.churn_window_days).toBe(7);
      expect(o.observed_at).toBe(new Date(NOW).toISOString());
    }
    expect(got[1]!.merged_at).toBe(iso(28));
    // Only counts and states: no message, path or line went in.
    const sent = JSON.stringify(outcomes);
    for (const word of [MESSAGE_WORDS, "x.txt", "z one", "base 1"])
      expect(sent).not.toContain(word);
  });

  test("a longer window waits for the churn; a shorter one counts less", async () => {
    const run = (churnDays: number) => compute({ churnDays });
    const short = byNumber((await run(1)).outcomes);
    // One day after #3 merged, nothing was rewritten yet.
    expect(short[3]!.churned_lines).toBe(0);
    expect(short[6]!.churned_lines).toBe(0);
    const long = byNumber((await run(4)).outcomes);
    // 4 days after #3: the rework at day 20 counts, the one at 15 doesn't.
    expect(long[3]!.churned_lines).toBe(6);
    expect(long[4]!.churned_lines).toBe(0);
    const wide = byNumber((await run(90)).outcomes);
    expect(wide[1]!.churned_lines).toBeNull();
  });

  test("a PR whose head can't be found is left out, and why", async () => {
    const root = mkdtempSync(join(tmpdir(), "nodrail-outcomes-bare-"));
    try {
      gitAt(
        root,
        1,
        "clone",
        "-q",
        `file://${join(history.root, "origin.git")}`,
        "ci",
      );
      const { outcomes, skipped } = await compute(
        { fetchHead: () => null },
        join(root, "ci"),
      );
      // A squash merge's head, and a rebase merge's original one, are only
      // on the remote's pull refs.
      const reason =
        "its head commit isn't in this clone, even after fetching it";
      expect(skipped).toEqual([
        { pr: 4, reason },
        { pr: 5, reason },
      ]);
      expect(outcomes).toHaveLength(5);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a PR into another branch, or not merged, isn't counted", async () => {
    const { outcomes } = await compute({
      pullsFor: async (sha) =>
        (history.pulls.get(sha) ?? []).map((p) =>
          p.number === 1
            ? { ...p, baseRef: "release" }
            : p.number === 2
              ? { ...p, mergedAt: null }
              : p,
        ),
    });
    expect(outcomes.map((o) => o.pr_number)).not.toContain(1);
    expect(outcomes.map((o) => o.pr_number)).not.toContain(2);
  });
});

describe("GitHub's API", () => {
  const answering =
    (response: Response | Error) => async (url: string | URL) => {
      if (response instanceof Error) throw response;
      expect(String(url)).toBe(
        `${API}/repos/acme/shop/commits/abc/pulls?per_page=100`,
      );
      return response;
    };
  const read = (response: Response | Error) =>
    githubPulls({
      fetch: answering(response) as unknown as typeof fetch,
      apiUrl: `${API}/`,
      repository: "acme/shop",
      token: "t",
    })("abc");

  test("reads only the PR's number, branches, commits and merge time", async () => {
    expect(
      await read(
        new Response(
          JSON.stringify([
            {
              number: 3,
              title: "never read",
              merged_at: "2026-11-01T00:00:00Z",
              merge_commit_sha: "m",
              head: { ref: "feat", sha: "h" },
              base: { ref: "main" },
            },
            { number: 4 },
          ]),
        ),
      ),
    ).toEqual([
      {
        number: 3,
        mergedAt: "2026-11-01T00:00:00Z",
        mergeSha: "m",
        headRef: "feat",
        headSha: "h",
        baseRef: "main",
      },
    ]);
  });

  test("an unknown commit has no PR; a refusal or a broken answer is an error", async () => {
    expect(await read(new Response("", { status: 404 }))).toEqual([]);
    expect(await read(new Response("", { status: 422 }))).toEqual([]);
    await expect(read(new Response("", { status: 403 }))).rejects.toThrow(
      /HTTP 403.*pull-requests: read/,
    );
    await expect(read(new Response("{}"))).rejects.toThrow(/a list/);
    await expect(read(new Error("ENOTFOUND"))).rejects.toThrow(/ENOTFOUND/);
  });
});

// ── The command, end to end ─────────────────────────────────────────────────

type Seen = { url: string; init?: RequestInit };

function job(
  answers: (Response | Error)[] = [],
  env: Record<string, string> = {},
) {
  const seen: Seen[] = [];
  const queue = [...answers];
  let tokens = 0;
  const fetcher = (async (url: string | URL, init?: RequestInit) => {
    const target = String(url);
    seen.push({ url: target, init });
    if (target.startsWith("https://actions.example/"))
      return new Response(JSON.stringify({ value: `jwt-${(tokens += 1)}` }));
    if (target.startsWith(API)) {
      const sha = /commits\/([0-9a-f]+)\/pulls/.exec(target)![1]!;
      const pulls = (history.pulls.get(sha) ?? []).map((p) => ({
        number: p.number,
        merged_at: p.mergedAt,
        merge_commit_sha: p.mergeSha,
        head: { ref: p.headRef, sha: p.headSha },
        base: { ref: p.baseRef },
      }));
      return new Response(JSON.stringify(pulls));
    }
    const next = queue.shift()!;
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
  const io = fakeIo({
    cwd: history.ci,
    fetch: fetcher,
    env: {
      NODRAIL_URL: "https://nodrail.example",
      ACTIONS_ID_TOKEN_REQUEST_URL:
        "https://actions.example/token?api-version=2.0",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "actions-request-token",
      GITHUB_REPOSITORY: "acme/shop",
      GITHUB_REPOSITORY_ID: "4242",
      GITHUB_TOKEN: "ghs_read_only",
      GITHUB_API_URL: API,
      GITHUB_REF_NAME: "main",
      ...env,
    },
  });
  const run = (...args: string[]) =>
    io.run(
      "outcome",
      "submit",
      "--workspace",
      WORKSPACE,
      "-e",
      "production",
      ...args,
    );
  const posts = () =>
    seen.filter((s) => s.url === "https://nodrail.example/api/v1/outcomes");
  return { io, run, seen, posts };
}

const stored = (stored: number, ignored = 0) =>
  new Response(JSON.stringify({ stored, ignored }));

describe("nodrail outcome submit", () => {
  test("reads PRs with the job's token, then posts the counts with its OIDC token", async () => {
    const { io, run, seen, posts } = job([stored(7)]);
    expect(await run()).toBe(SUBMIT_EXIT.stored);
    const api = seen.find((s) => s.url.startsWith(API))!;
    expect((api.init!.headers as Record<string, string>).authorization).toBe(
      "Bearer ghs_read_only",
    );
    const oidc = new URL(
      seen.find((s) => s.url.startsWith("https://actions.example/"))!.url,
    );
    expect(oidc.searchParams.get("audience")).toBe(
      `https://nodrail.example/w/${WORKSPACE}`,
    );
    const [post] = posts();
    expect((post!.init!.headers as Record<string, string>).authorization).toBe(
      "Bearer jwt-1",
    );
    const body = JSON.parse(post!.init!.body as string);
    expect(body).toMatchObject({
      workspace: WORKSPACE,
      environment: "production",
      repository_id: "4242",
      repository: "acme/shop",
    });
    expect(body.outcomes).toHaveLength(7);
    expect(JSON.stringify(body)).not.toContain(MESSAGE_WORDS);
    // The GitHub token goes to GitHub only.
    expect(JSON.stringify(posts())).not.toContain("ghs_read_only");
    expect(io.stdout()).toBe(
      "Sent PR outcomes of acme/shop: 7 stored, 0 already known.",
    );
  });

  test("--dry-run prints what would be sent and sends nothing", async () => {
    const { io, run, seen } = job();
    expect(await run("--dry-run", "--since", "5d")).toBe(0);
    const [body] = JSON.parse(io.stdout());
    expect(body.outcomes.map((o: Outcome) => o.pr_number)).toEqual([6]);
    expect(seen.every((s) => s.url.startsWith(API))).toBe(true);
  });

  test("--json answers the totals; nothing merged answers so", async () => {
    const answered = job([stored(5, 2)]);
    expect(await answered.run("--json", "--churn-days", "3")).toBe(0);
    expect(JSON.parse(answered.io.stdout())).toEqual({ stored: 5, ignored: 2 });
    const quiet = job([], { GITHUB_REF_NAME: "" });
    expect(await quiet.run("--since", "1d", "--branch", "main")).toBe(0);
    expect(quiet.io.stdout()).toMatch(
      /^No pull requests merged into main since/,
    );
    expect(quiet.posts()).toEqual([]);
  });

  test("a refusal exits 3 with its code; an unreachable control plane is retried, then exits 4", async () => {
    const refused = job([
      new Response(
        JSON.stringify({
          error: { code: "outcomes-not-accepted", request_id: "r1" },
        }),
        { status: 403 },
      ),
    ]);
    expect(await refused.run()).toBe(SUBMIT_EXIT.rejected);
    expect(refused.io.stderr()).toContain(
      "Cloud refused PR outcomes: outcomes-not-accepted (request r1)",
    );
    const down = job([
      new Error("ECONNREFUSED"),
      new Response("", { status: 503 }),
      new Error("ECONNREFUSED"),
    ]);
    expect(await down.run()).toBe(SUBMIT_EXIT.unreachable);
    expect(down.posts()).toHaveLength(3);
    expect(new Set(down.posts().map((s) => s.init!.body as string)).size).toBe(
      1,
    );
    expect(down.io.stderr()).toContain(
      "couldn't reach https://nodrail.example to submit PR outcomes",
    );
  });

  test("submissions hold at most 100 PRs each", () => {
    const many = Array.from({ length: 201 }, () => history.expected[1]);
    expect(batches(many as Outcome[]).map((each) => each.length)).toEqual([
      100, 100, 1,
    ]);
    expect(batches([])).toEqual([]);
  });

  test("says what's missing outside a GitHub Actions job, and refuses bad flags", async () => {
    const cases: [Record<string, string>, string[], RegExp][] = [
      [
        { GITHUB_REPOSITORY: "" },
        [],
        /GITHUB_REPOSITORY and GITHUB_REPOSITORY_ID/,
      ],
      [{ GITHUB_TOKEN: "" }, [], /Set GITHUB_TOKEN/],
      [
        {},
        ["--churn-days", "0"],
        /--churn-days is a number of days from 1 to 90/,
      ],
      [{}, ["--churn-days", "91"], /from 1 to 90/],
      [{}, ["--since", "30"], /--since is a number of days from 1 to 365/],
      [{}, ["extra"], /Usage:/],
      [{}, ["--branch", "nope"], /There is no branch nope/],
      [
        { ACTIONS_ID_TOKEN_REQUEST_URL: "" },
        [],
        /No GitHub Actions OIDC token here/,
      ],
    ];
    for (const [env, args, said] of cases) {
      const { io, run } = job([], env);
      expect(await run(...args), String(said)).not.toBe(0);
      expect(io.stderr()).toMatch(said);
    }
    const { io } = job();
    expect(await io.run("outcome", "submit", "-e", "production")).toBe(2);
    expect(io.stderr()).toMatch(/--workspace/);
  });

  test("refuses a shallow clone, which can't tell what a PR changed", async () => {
    const root = mkdtempSync(join(tmpdir(), "nodrail-outcomes-shallow-"));
    try {
      gitAt(
        root,
        1,
        "clone",
        "-q",
        "--depth",
        "1",
        `file://${join(history.root, "origin.git")}`,
        "ci",
      );
      const { io } = job();
      io.io.cwd = join(root, "ci");
      expect(
        await io.run(
          "outcome",
          "submit",
          "--workspace",
          WORKSPACE,
          "-e",
          "production",
        ),
      ).toBe(1);
      expect(io.stderr()).toContain("fetch-depth: 0");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("help, and the usage of an unknown subcommand", async () => {
    const { io } = job();
    expect(await io.run("outcome", "--help")).toBe(0);
    expect(io.stdout()).toContain("nodrail outcome submit --workspace <id>");
    expect(await io.run("outcome", "send")).toBe(2);
  });
});
