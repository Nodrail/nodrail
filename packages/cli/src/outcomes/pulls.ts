// Which pull request a default-branch commit came from, as GitHub's REST
// API says, read with the job's read-only GITHUB_TOKEN. Only the PR's
// number, branches, head commit and repository, merge commit and merge time
// are read; its title, body and author never.
//
// The token may make 1,000 requests an hour in a repository, so the PRs
// closed into the branch since `since` are listed first, 100 a page, and
// each one's merge commit found among them. Only a commit that is no PR's
// merge commit (one a rebase merge landed before its last, or a direct
// push) is asked about on its own (`GET /repos/{repo}/commits/{sha}/pulls`).
import { CliError } from "../io.ts";

export type Pull = {
  number: number;
  mergedAt: string | null;
  mergeSha: string | null;
  headRef: string;
  headSha: string;
  /** `owner/name` of the head branch's repository; null when it's gone. */
  headRepo: string | null;
  baseRef: string;
};

/** The pull requests GitHub associates with a commit. */
export type PullsFor = (sha: string) => Promise<Pull[]>;

type Raw = {
  number?: unknown;
  merged_at?: unknown;
  merge_commit_sha?: unknown;
  updated_at?: unknown;
  head?: { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown } };
  base?: { ref?: unknown };
};

const text = (value: unknown) => (typeof value === "string" ? value : null);

function readPull(raw: Raw): Pull | null {
  const headRef = text(raw.head?.ref);
  const headSha = text(raw.head?.sha);
  const baseRef = text(raw.base?.ref);
  if (typeof raw.number !== "number" || !headRef || !headSha || !baseRef)
    return null;
  return {
    number: raw.number,
    mergedAt: text(raw.merged_at),
    mergeSha: text(raw.merge_commit_sha),
    headRef,
    headSha,
    headRepo: text(raw.head?.repo?.full_name),
    baseRef,
  };
}

const PAGE = 100;
/** Listed PRs are read this much further back than `since`, for clock skew. */
const LIST_MARGIN_MS = 86_400_000;

/** Whether GitHub refused because the token's request budget is spent. */
function rateLimited(response: Response) {
  if (response.status === 429) return true;
  return (
    response.status === 403 &&
    (response.headers.get("x-ratelimit-remaining") === "0" ||
      response.headers.has("retry-after"))
  );
}

function rateLimitError(response: Response) {
  const reset = Number(response.headers.get("x-ratelimit-reset"));
  const retry = Number(response.headers.get("retry-after"));
  const when =
    Number.isFinite(reset) && reset > 0
      ? ` until ${new Date(reset * 1000).toISOString()}`
      : Number.isFinite(retry) && retry > 0
        ? ` for ${retry} s`
        : "";
  return new CliError(
    `GitHub's API rate limit for the job's GITHUB_TOKEN is spent${when} (HTTP ${response.status}). Nothing was sent; the next run sends these outcomes.`,
  );
}

/** GitHub's API for one repository's PRs into `branch`, with the job's token. */
export function githubPulls(options: {
  fetch: typeof fetch;
  apiUrl: string;
  repository: string;
  token: string;
  branch: string;
  since: Date;
}): PullsFor {
  const base = `${options.apiUrl.replace(/\/+$/, "")}/repos/${options.repository}`;

  /** A JSON list from GitHub, `what` naming it in an error; null for 404/422. */
  async function list(path: string, what: string): Promise<Raw[] | null> {
    let response: Response;
    try {
      response = await options.fetch(`${base}${path}`, {
        headers: {
          authorization: `Bearer ${options.token}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
        },
      });
    } catch (error) {
      throw new CliError(
        `GitHub's API didn't answer for ${what}: ${(error as Error).message}`,
      );
    }
    if (rateLimited(response)) throw rateLimitError(response);
    if (response.status === 404 || response.status === 422) return null;
    if (!response.ok)
      throw new CliError(
        `GitHub's API refused to list ${what} (HTTP ${response.status}). Does the job's GITHUB_TOKEN have \`contents: read\` and \`pull-requests: read\`?`,
      );
    const body = (await response.json().catch(() => null)) as unknown;
    if (!Array.isArray(body))
      throw new CliError("GitHub's API answered something other than a list.");
    return body as Raw[];
  }

  /** PRs closed into the branch since `since`, by their merge commit. */
  async function mergedInto() {
    const byMerge = new Map<string, Pull>();
    const until = options.since.getTime() - LIST_MARGIN_MS;
    const query = new URLSearchParams({
      state: "closed",
      base: options.branch,
      sort: "updated",
      direction: "desc",
      per_page: String(PAGE),
    });
    for (let page = 1; ; page += 1) {
      const raws =
        (await list(
          `/pulls?${query}&page=${page}`,
          `the pull requests closed into ${options.branch}`,
        )) ?? [];
      for (const raw of raws) {
        const pull = readPull(raw);
        if (pull?.mergedAt && pull.mergeSha) byMerge.set(pull.mergeSha, pull);
      }
      const last = text(raws.at(-1)?.updated_at);
      // Sorted by last update, newest first: a PR merged since `since` was
      // updated since, so the listing stops at the first page older than it.
      if (raws.length < PAGE || (last && Date.parse(last) < until))
        return byMerge;
    }
  }

  let merged: Promise<Map<string, Pull>> | null = null;
  return async (sha) => {
    merged ??= mergedInto();
    const pull = (await merged).get(sha);
    if (pull) return [pull];
    const raws = await list(
      `/commits/${sha}/pulls?per_page=${PAGE}`,
      `the pull requests of commit ${sha.slice(0, 12)}`,
    );
    // A commit GitHub doesn't know (pushed elsewhere, or gone): no PR.
    return (raws ?? []).flatMap((raw) => readPull(raw) ?? []);
  };
}
