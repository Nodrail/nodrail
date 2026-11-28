// Which pull request a default-branch commit came from, as GitHub's REST
// API says (`GET /repos/{repo}/commits/{sha}/pulls`), read with the job's
// read-only GITHUB_TOKEN. Only the PR's number, branches, head commit,
// merge commit and merge time are read; its title, body and author never.
import { CliError } from "../io.ts";

export type Pull = {
  number: number;
  mergedAt: string | null;
  mergeSha: string | null;
  headRef: string;
  headSha: string;
  baseRef: string;
};

/** The pull requests GitHub associates with a commit. */
export type PullsFor = (sha: string) => Promise<Pull[]>;

type Raw = {
  number?: unknown;
  merged_at?: unknown;
  merge_commit_sha?: unknown;
  head?: { ref?: unknown; sha?: unknown };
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
    baseRef,
  };
}

/** GitHub's API for one repository, with the job's token. */
export function githubPulls(options: {
  fetch: typeof fetch;
  apiUrl: string;
  repository: string;
  token: string;
}): PullsFor {
  const base = options.apiUrl.replace(/\/+$/, "");
  return async (sha) => {
    const url = `${base}/repos/${options.repository}/commits/${sha}/pulls?per_page=100`;
    let response: Response;
    try {
      response = await options.fetch(url, {
        headers: {
          authorization: `Bearer ${options.token}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
        },
      });
    } catch (error) {
      throw new CliError(
        `GitHub's API didn't answer for commit ${sha.slice(0, 12)}: ${(error as Error).message}`,
      );
    }
    // A commit GitHub doesn't know (pushed elsewhere, or gone): no PR.
    if (response.status === 404 || response.status === 422) return [];
    if (!response.ok)
      throw new CliError(
        `GitHub's API refused to list the pull requests of commit ${sha.slice(0, 12)} (HTTP ${response.status}). Does the job's GITHUB_TOKEN have \`contents: read\` and \`pull-requests: read\`?`,
      );
    const body = (await response.json().catch(() => null)) as unknown;
    if (!Array.isArray(body))
      throw new CliError("GitHub's API answered something other than a list.");
    return body.flatMap((raw: Raw) => readPull(raw) ?? []);
  };
}
