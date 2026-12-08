// `nodrail outcome submit` against a scripted git history: PRs merged with
// a merge commit, merged and then reverted, changed while merging and then
// churned, squash merged (its head only on the remote's pull ref), rebase
// merged, reverted and put back, one whose file is moved within its churn
// window, one that renames a file, and one whose churn window is still open.
// GitHub's API and Actions' OIDC endpoint are stood in for; git is real.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SUBMIT_EXIT } from "../src/commands/ci-submit.ts";
import { MAX_SUBMISSION_BYTES, submissions } from "../src/commands/outcome.ts";
import { computeOutcomes, type Outcome } from "../src/outcomes/compute.ts";
import { gitIn } from "../src/outcomes/git.ts";
import { githubPulls, type Pull } from "../src/outcomes/pulls.ts";
import { ACTIONS_ENV, actionsFetch } from "./support/actions-job.ts";
import { fakeIo } from "./support/fake-io.ts";

const DAY = 86_400_000;
/** Whole seconds, as git keeps commit times. */
const NOW = Math.floor(Date.now() / 1000) * 1000;
const WORKSPACE = "6d1c2f0a-1111-4111-8111-111111111111";
const REPOSITORY = "acme/shop";
const API = "https://api.github.test";
/** Whether a request went to the GitHub API: its parsed origin, not a prefix. */
const toApi = (url: string) =>
  URL.canParse(url) && new URL(url).origin === new URL(API).origin;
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
      headRepo: REPOSITORY,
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

  // #8: adds a file, which is only moved (no line changed) within its
  // churn window: none of its lines churned.
  const head8 = branch(work, 8, "feat-moved", 14.8, {
    "d.txt": lines("d", 30),
  });
  pull(8, "feat-moved", head8, mergeNoFf("feat-moved", 14.5, 8), 14.5);
  gitAt(work, 13, "mv", "d.txt", "src-d.txt");
  commit(work, 13, {}, "move d");

  // #9: renames a file and adds two lines to it: only those two count.
  gitAt(work, 12.6, "checkout", "-q", "-b", "feat-rename", "main");
  gitAt(work, 12.6, "mv", "base.txt", "moved.txt");
  const head9 = commit(
    work,
    12.6,
    { "moved.txt": lines("base", 10) + "extra 1\nextra 2\n" },
    `${MESSAGE_WORDS} for #9`,
  );
  gitAt(work, 12.6, "push", "-q", "origin", `${head9}:refs/pull/9/head`);
  gitAt(work, 12.6, "checkout", "-q", "main");
  pull(9, "feat-rename", head9, mergeNoFf("feat-rename", 12.4, 9), 12.4);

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
      8: { lines_added: 30, lines_removed: 0, churned_lines: 0 },
      9: { lines_added: 2, lines_removed: 0, churned_lines: 0 },
    },
  };
}

let history: History;
// The history is about a hundred git processes run one after another (each
// push and clone starts more), 1.5 s on a laptop. On a Windows runner, beside
// the slowest files, it once took over the default 30 s: it is set up, not
// checked, so it gets the time a slow machine needs.
beforeAll(() => {
  history = script();
}, 120_000);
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
    repository: REPOSITORY,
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
    expect(outcomes.map((o) => o.pr_number)).toEqual([
      1, 2, 3, 8, 9, 4, 5, 7, 6,
    ]);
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
      expect(outcomes).toHaveLength(7);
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

  test("a PR from a fork is left out: its branch is no run's here", async () => {
    const { outcomes, skipped } = await compute({
      pullsFor: async (sha) =>
        (history.pulls.get(sha) ?? []).map((p) =>
          p.number === 1
            ? { ...p, headRepo: "someone/shop" }
            : p.number === 2
              ? { ...p, headRepo: null }
              : p.number === 3
                ? { ...p, headRepo: "ACME/Shop" }
                : p,
        ),
    });
    const reason = "its head branch is in another repository (a fork)";
    expect(skipped).toEqual([
      { pr: 1, reason },
      { pr: 2, reason },
    ]);
    // GitHub names a repository in any letter case.
    expect(outcomes.map((o) => o.pr_number)).toContain(3);
  });
});

describe("GitHub's API", () => {
  const SINCE = new Date("2026-10-01T00:00:00Z");
  const LIST = `${API}/repos/acme/shop/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=100`;
  const raw = (number: number, updated: string, merge: string | null) => ({
    number,
    title: "never read",
    merged_at: merge ? "2026-11-01T00:00:00Z" : null,
    merge_commit_sha: merge,
    updated_at: updated,
    head: { ref: `feat-${number}`, sha: "h", repo: { full_name: "acme/shop" } },
    base: { ref: "main" },
  });

  /** githubPulls over `answer`, with the URLs it asked for. */
  function api(answer: (url: string) => Response | Error) {
    const asked: string[] = [];
    const pullsFor = githubPulls({
      fetch: (async (url: string | URL) => {
        asked.push(String(url));
        const response = answer(String(url));
        if (response instanceof Error) throw response;
        return response;
      }) as unknown as typeof fetch,
      apiUrl: `${API}/`,
      repository: "acme/shop",
      token: "t",
      branch: "main",
      since: SINCE,
    });
    return { pullsFor, asked };
  }
  const json = (body: unknown) => new Response(JSON.stringify(body));

  test("lists the PRs closed into the branch once, a page at a time, until they're older than --since", async () => {
    const page1 = Array.from({ length: 100 }, (_, at) =>
      raw(
        at + 1,
        "2026-11-20T00:00:00Z",
        (at + 1).toString(16).padStart(40, "0"),
      ),
    );
    // The page's last PR was updated before --since (less a day): no more.
    const page2 = [
      raw(101, "2026-10-15T00:00:00Z", "e".repeat(40)),
      raw(102, "2026-10-15T00:00:00Z", null),
      raw(103, "2026-09-01T00:00:00Z", "f".repeat(40)),
      ...Array.from({ length: 97 }, () =>
        raw(104, "2026-09-01T00:00:00Z", null),
      ),
    ];
    const { pullsFor, asked } = api((url) =>
      url === `${LIST}&page=1`
        ? json(page1)
        : url === `${LIST}&page=2`
          ? json(page2)
          : url.includes("/commits/")
            ? json([raw(7, "2026-11-20T00:00:00Z", "a".repeat(40))])
            : new Response("", { status: 500 }),
    );
    expect(await pullsFor("1".padStart(40, "0"))).toEqual([
      {
        number: 1,
        mergedAt: "2026-11-01T00:00:00Z",
        mergeSha: "1".padStart(40, "0"),
        headRef: "feat-1",
        headSha: "h",
        headRepo: "acme/shop",
        baseRef: "main",
      },
    ]);
    expect((await pullsFor("e".repeat(40)))[0]!.number).toBe(101);
    // Each merge commit found in the listing: two requests in all.
    for (let at = 2; at <= 100; at += 1)
      await pullsFor(at.toString(16).padStart(40, "0"));
    expect(asked).toEqual([`${LIST}&page=1`, `${LIST}&page=2`]);
    // A commit that merged no listed PR is asked about on its own.
    expect((await pullsFor("b".repeat(40)))[0]!.number).toBe(7);
    expect(asked.at(-1)).toBe(
      `${API}/repos/acme/shop/commits/${"b".repeat(40)}/pulls?per_page=100`,
    );
    expect(asked).toHaveLength(3);
  });

  test("reads the head's repository, or null when the fork is gone", async () => {
    const gone = { ...raw(5, "2026-11-20T00:00:00Z", "c".repeat(40)) };
    gone.head = { ...gone.head, repo: null as never };
    const { pullsFor } = api((url) =>
      url.startsWith(LIST) ? json([gone, { number: 4 }]) : json([]),
    );
    expect(await pullsFor("c".repeat(40))).toMatchObject([
      { number: 5, headRepo: null },
    ]);
  });

  test("an unknown commit has no PR; a refusal or a broken answer is an error", async () => {
    const commit = (response: Response | Error) =>
      api((url) => (url.startsWith(LIST) ? json([]) : response)).pullsFor(
        "abc",
      );
    expect(await commit(new Response("", { status: 404 }))).toEqual([]);
    expect(await commit(new Response("", { status: 422 }))).toEqual([]);
    await expect(commit(new Response("", { status: 403 }))).rejects.toThrow(
      /HTTP 403.*pull-requests: read/,
    );
    await expect(commit(new Response("{}"))).rejects.toThrow(/a list/);
    await expect(commit(new Error("ENOTFOUND"))).rejects.toThrow(/ENOTFOUND/);
    const listing = api(() => new Response("", { status: 401 }));
    await expect(listing.pullsFor("abc")).rejects.toThrow(
      /closed into main \(HTTP 401\)/,
    );
  });

  test("a spent rate limit says so, not that the token lacks permissions", async () => {
    const limited = (status: number, headers: Record<string, string>) =>
      api(() => new Response("", { status, headers })).pullsFor("abc");
    await expect(
      limited(403, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": "1795000000",
      }),
    ).rejects.toThrow(
      /rate limit .* spent until 2026-11-18T.*\(HTTP 403\)\. Nothing was sent/,
    );
    await expect(limited(429, { "retry-after": "60" })).rejects.toThrow(
      /rate limit .* spent for 60 s \(HTTP 429\)/,
    );
    await expect(limited(403, { "retry-after": "5" })).rejects.toThrow(
      /rate limit/,
    );
    await expect(limited(429, {})).rejects.toThrow(/spent \(HTTP 429\)/);
  });
});

// ── The command, end to end ─────────────────────────────────────────────────

/** A PR as GitHub's API answers it. */
const rawPull = (p: Pull) => ({
  number: p.number,
  merged_at: p.mergedAt,
  merge_commit_sha: p.mergeSha,
  updated_at: p.mergedAt,
  head: { ref: p.headRef, sha: p.headSha, repo: { full_name: p.headRepo } },
  base: { ref: p.baseRef },
});

/** GitHub's API: the PRs closed into main, and which PRs a commit belongs to. */
function githubApi(url: string) {
  if (!toApi(url)) return null;
  if (url.includes("/pulls?state=closed")) {
    const all = new Map(
      [...history.pulls.values()].flat().map((p) => [p.number, p]),
    );
    return new Response(JSON.stringify([...all.values()].map(rawPull)));
  }
  const sha = /commits\/([0-9a-f]+)\/pulls/.exec(url)![1]!;
  return new Response(
    JSON.stringify((history.pulls.get(sha) ?? []).map(rawPull)),
  );
}

function job(
  answers: (Response | Error)[] = [],
  env: Record<string, string> = {},
  api: (url: string) => Response | null = githubApi,
) {
  const { fetcher, seen } = actionsFetch(answers, {
    token: (n) => `jwt-${n}`,
    other: api,
  });
  const io = fakeIo({
    cwd: history.ci,
    fetch: fetcher,
    env: {
      ...ACTIONS_ENV,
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
    const { io, run, seen, posts } = job([stored(9)]);
    expect(await run()).toBe(SUBMIT_EXIT.stored);
    // The PRs are listed once; no merge commit is asked about on its own.
    const asked = seen.filter((s) => toApi(s.url)).map((s) => s.url);
    expect(asked.filter((url) => url.includes("/pulls?state=closed"))).toEqual([
      `${API}/repos/acme/shop/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=100&page=1`,
    ]);
    const merges = [...history.pulls.values()].flat().map((p) => p.mergeSha);
    for (const sha of merges)
      expect(asked.some((url) => url.includes(`/commits/${sha}/`))).toBe(false);
    const api = seen.find((s) => toApi(s.url))!;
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
    expect(body.outcomes).toHaveLength(9);
    expect(JSON.stringify(body)).not.toContain(MESSAGE_WORDS);
    // The GitHub token goes to GitHub only.
    expect(JSON.stringify(posts())).not.toContain("ghs_read_only");
    expect(io.stdout()).toBe(
      "Sent PR outcomes of acme/shop: 9 stored, 0 already known.",
    );
  });

  test("--dry-run prints what would be sent and sends nothing", async () => {
    const { io, run, seen } = job();
    expect(await run("--dry-run", "--since", "5d", "--churn-days", "3")).toBe(
      0,
    );
    const [body] = JSON.parse(io.stdout());
    expect(body.outcomes.map((o: Outcome) => o.pr_number)).toEqual([6]);
    expect(seen.every((s) => toApi(s.url))).toBe(true);
  });

  test("sends the shared keys nodrail.yaml reads from each head branch, and no others", async () => {
    const manifest = join(history.ci, "nodrail.yaml");
    writeFileSync(
      manifest,
      `keys:
  kind:
    from: ["branch:^feat-(re[a-z]+)$"]
    share: cloud
  area:
    from: ["branch:^feat-([a-z]+)$"]
`,
    );
    try {
      const { io, run } = job();
      expect(await run("--dry-run")).toBe(0);
      const [body] = JSON.parse(io.stdout());
      const keys = Object.fromEntries(
        body.outcomes.map((o: Outcome) => [o.head_branch, o.keys ?? null]),
      );
      expect(keys).toMatchObject({
        "feat-reverted": { kind: "reverted" },
        "feat-rebase": { kind: "rebase" },
        "feat-merged": null,
        "feat-squash": null,
      });
      // `area` stays on the machine: never sent.
      expect(io.stdout()).not.toContain('"area"');
      // A declaration that doesn't check sends none, and says so.
      writeFileSync(manifest, 'keys:\n  kind:\n    from: ["branch:(a+)+"]\n');
      const broken = job();
      expect(await broken.run("--dry-run")).toBe(0);
      expect(broken.io.stdout()).not.toContain('"keys"');
      expect(broken.io.stderr()).toContain(
        "keys: in nodrail.yaml doesn't check",
      );
    } finally {
      rmSync(manifest);
    }
  });

  test("--json answers the totals; nothing merged answers so", async () => {
    const answered = job([stored(5, 2)]);
    expect(await answered.run("--json", "--churn-days", "3")).toBe(0);
    expect(JSON.parse(answered.io.stdout())).toEqual({ stored: 5, ignored: 2 });
    const quiet = job([], { GITHUB_REF_NAME: "" }, (url) =>
      toApi(url) ? new Response("[]") : null,
    );
    expect(await quiet.run("--branch", "main")).toBe(0);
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

  test("submissions hold at most 100 PRs each, and fit the control plane's body limit", () => {
    const envelope = {
      workspace: WORKSPACE,
      environment: "production",
      repository_id: "4242",
      repository: REPOSITORY,
    };
    const one: Outcome = {
      pr_number: 2_147_483_647,
      head_branch: "feat",
      base_branch: "main",
      merge_sha: "a".repeat(40),
      merged_at: iso(10),
      merged_unmodified: true,
      reverted: true,
      reverted_at: iso(9),
      lines_added: 2_147_483_647,
      lines_removed: 2_147_483_647,
      churn_window_days: 90,
      churned_lines: 2_147_483_647,
      observed_at: iso(1),
    };
    const many = (count: number, branch: string) =>
      Array.from({ length: count }, (_, at) => ({
        ...one,
        pr_number: at + 1,
        head_branch: branch,
        base_branch: branch,
      }));
    const counts = (outcomes: Outcome[]) =>
      submissions(envelope, outcomes).map((each) => each.outcomes.length);
    expect(counts(many(201, "feat"))).toEqual([100, 100, 1]);
    expect(submissions(envelope, [])).toEqual([]);
    // 100 PRs whose branch names are as long as the control plane takes
    // (200 characters), in ASCII and in three-byte characters.
    for (const branch of ["b".repeat(200), "ü€".repeat(100)]) {
      const outcomes = many(100, branch);
      const bodies = submissions(envelope, outcomes);
      expect(bodies.length).toBeGreaterThan(1);
      for (const body of bodies) {
        expect(body).toMatchObject(envelope);
        expect(
          Buffer.byteLength(JSON.stringify(body), "utf8"),
        ).toBeLessThanOrEqual(MAX_SUBMISSION_BYTES);
      }
      // Every PR once, in order.
      expect(bodies.flatMap((body) => body.outcomes)).toEqual(outcomes);
    }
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
      // A PR would leave the read range before its churn window passes.
      [
        {},
        ["--churn-days", "45"],
        /--since must reach at least 2 days past --churn-days \(--since 47d or more/,
      ],
      [{}, ["--churn-days", "9", "--since", "10d"], /--since 11d or more/],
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
