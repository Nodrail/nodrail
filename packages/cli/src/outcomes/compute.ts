// What happened to each pull request merged into the default branch, from
// git alone (the GitHub API only says which PR a commit merged):
//
// - merged unmodified: `git merge-tree --write-tree <before> <PR head>` is
//   the merge's own tree, so nothing was changed while merging;
// - reverted: a later commit on the branch says `This reverts commit <sha>`
//   of the merge or one of the PR's commits, and wasn't itself reverted;
// - lines added and removed: numstat from the branch before the merge,
//   a renamed or moved file counted by what changed in it;
// - churned lines: the PR's added lines git blame no longer attributes to
//   the PR's commits once `churn days` have passed, a file renamed or moved
//   since blamed where it is then; null until then.
//
// Merge commits, squash merges and rebase merges are all read the same
// way: `before` is the branch just before the PR's first commit landed.
import {
  branchAt,
  commitsAfter,
  commitsBetween,
  firstParentCommits,
  hasCommit,
  linesFrom,
  mergedTree,
  numstat,
  pathsSince,
  treeOf,
  type Commit,
  type Git,
} from "./git.ts";
import type { Pull, PullsFor } from "./pulls.ts";

const DAY_MS = 86_400_000;
/** What the control plane takes as a branch name and a merge commit. */
const MAX_BRANCH = 200;
const SHA1 = /^[0-9a-f]{40}$/;
const REVERTS = /This reverts commit ([0-9a-f]{40})/g;

/** One merged PR, as `POST /api/v1/outcomes` takes it: counts and states. */
export type Outcome = {
  pr_number: number;
  head_branch: string;
  base_branch: string;
  merge_sha: string;
  merged_at: string;
  merged_unmodified: boolean;
  reverted: boolean;
  reverted_at: string | null;
  lines_added: number;
  lines_removed: number;
  churn_window_days: number;
  churned_lines: number | null;
  observed_at: string;
  /** The shared keys its head branch gives, read with nodrail.yaml's keys. */
  keys?: Record<string, string>;
};

/** A merged PR left out, and why. */
export type Skipped = { pr: number; reason: string };

type Merge = { pull: Pull; commit: Commit; group: Commit[] };

/**
 * Each PR merged into `branch` among its own commits since `since`: the
 * commit that is the PR's merge commit, with the commits before it that
 * GitHub also ties to the PR (a rebase merge lands several).
 */
async function mergesOn(
  git: Git,
  read: { rev: string; branch: string; since: Date; pullsFor: PullsFor },
) {
  const merges: Merge[] = [];
  const landed = new Map<number, Commit[]>();
  for (const commit of firstParentCommits(git, read.rev, read.since)) {
    const pulls = (await read.pullsFor(commit.sha)).filter(
      (pull) => pull.mergedAt && pull.baseRef === read.branch,
    );
    const merged = pulls.find((pull) => pull.mergeSha === commit.sha);
    if (merged) {
      merges.push({
        pull: merged,
        commit,
        group: [...(landed.get(merged.number) ?? []), commit],
      });
      landed.delete(merged.number);
      continue;
    }
    for (const pull of pulls)
      landed.set(pull.number, [...(landed.get(pull.number) ?? []), commit]);
  }
  return merges;
}

/** The earliest revert of one of `commits` that stands. */
function revertOf(git: Git, merge: string, rev: string, commits: Set<string>) {
  const later = commitsAfter(git, merge, rev);
  const reverted = (message: string, of: (sha: string) => boolean) =>
    [...message.matchAll(REVERTS)].some((match) => of(match[1]!));
  const reverts = later.filter((c) =>
    reverted(c.message, (s) => commits.has(s)),
  );
  // A revert that was reverted itself put the work back.
  const standing = reverts.filter(
    (r) => !later.some((c) => reverted(c.message, (s) => s === r.sha)),
  );
  return (
    standing
      .map((c) => new Date(c.committedAt).toISOString())
      .sort()
      .at(0) ?? null
  );
}

type Settings = {
  git: Git;
  /** The repository the job runs for, `owner/name`, as GitHub names it. */
  repository: string;
  /** What git reads the default branch as: `origin/main`, or `main`. */
  rev: string;
  /** The default branch's name, as GitHub names a PR's base. */
  branch: string;
  since: Date;
  churnDays: number;
  now: Date;
  pullsFor: PullsFor;
  /** Fetches a PR's head when the clone lacks it (a squash merge's). */
  fetchHead(pr: number): void;
};

/** Why a merge can't be counted, or null when it can. */
function unreadable({ pull, group }: Merge, settings: Settings) {
  if (!SHA1.test(pull.mergeSha ?? "")) return "its merge commit isn't SHA-1";
  // A fork's branch isn't this repository's: no run here worked on it, and
  // its name (often patch-1 or fix-typo) would join an unrelated run here.
  if (pull.headRepo?.toLowerCase() !== settings.repository.toLowerCase())
    return "its head branch is in another repository (a fork)";
  if (pull.headRef.length > MAX_BRANCH || pull.baseRef.length > MAX_BRANCH)
    return `a branch name is over ${MAX_BRANCH} characters`;
  if (!group[0]!.parents[0]) return "it has no commit before it";
  if (!hasCommit(settings.git, pull.headSha)) settings.fetchHead(pull.number);
  if (!hasCommit(settings.git, pull.headSha))
    return "its head commit isn't in this clone, even after fetching it";
  return null;
}

/** One merged PR's counts. */
function outcomeOf(merge: Merge, settings: Settings): Outcome {
  const { git, rev, churnDays, now } = settings;
  const { pull, commit, group } = merge;
  const before = group[0]!.parents[0]!;
  const tree = mergedTree(git, before, pull.headSha);
  const files = numstat(git, before, commit.sha);
  const added = files.reduce((sum, file) => sum + file.added, 0);
  const prCommits = new Set([
    ...commitsBetween(git, before, pull.headSha),
    ...group.map((each) => each.sha),
  ]);
  const revertedAt = revertOf(git, commit.sha, rev, prCommits);
  const mergedAt = new Date(pull.mergedAt ?? commit.committedAt);
  const windowEnd = new Date(mergedAt.getTime() + churnDays * DAY_MS);
  let churned: number | null = null;
  if (now >= windowEnd) {
    const at = branchAt(git, rev, windowEnd);
    // A file renamed or moved since the merge is blamed where it is now.
    const moved = at ? pathsSince(git, commit.sha, at) : new Map();
    let surviving = 0;
    for (const file of files) {
      const path = moved.has(file.path) ? moved.get(file.path) : file.path;
      if (at && path && file.added > 0)
        surviving += Math.min(file.added, linesFrom(git, at, path, prCommits));
    }
    churned = Math.max(0, added - surviving);
  }
  return {
    pr_number: pull.number,
    head_branch: pull.headRef,
    base_branch: pull.baseRef,
    merge_sha: commit.sha,
    merged_at: mergedAt.toISOString(),
    merged_unmodified: tree !== null && tree === treeOf(git, commit.sha),
    reverted: revertedAt !== null,
    reverted_at: revertedAt,
    lines_added: added,
    lines_removed: files.reduce((sum, file) => sum + file.removed, 0),
    churn_window_days: churnDays,
    churned_lines: churned,
    observed_at: now.toISOString(),
  };
}

/** Every PR merged into the default branch since `since`, counted. */
export async function computeOutcomes(settings: Settings) {
  const outcomes: Outcome[] = [];
  const skipped: Skipped[] = [];
  for (const merge of await mergesOn(settings.git, settings)) {
    const why = unreadable(merge, settings);
    if (why) skipped.push({ pr: merge.pull.number, reason: why });
    else outcomes.push(outcomeOf(merge, settings));
  }
  return { outcomes, skipped };
}
