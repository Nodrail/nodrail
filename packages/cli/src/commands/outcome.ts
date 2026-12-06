// `nodrail outcome submit`: from a GitHub Actions job on the default
// branch, what happened to each pull request merged into it, for the
// control plane to set next to what the work cost. Git computes every
// count in the job (merged unmodified, reverted, lines added and removed,
// lines changed again within the churn window); GitHub's API, with the
// job's read-only GITHUB_TOKEN, only says which PR a commit merged. Only
// counts, states and the PR's number, branches and merge commit are sent,
// with the job's OIDC token: never a line, a title or a message. The keys
// nodrail.yaml declares `share: cloud` are read from each head branch here,
// with their `branch:` sources, and sent with it: the control plane never
// runs a team's expressions.
// Exit codes: 0 sent (or nothing to send), 3 refused, 4 not reached.
import { visible } from "../api.ts";
import { resolveUrl } from "../config.ts";
import { CliError, UsageError, type Io } from "../io.ts";
import { computeOutcomes, type Outcome } from "../outcomes/compute.ts";
import { gitIn, type Git } from "../outcomes/git.ts";
import { branchKeys, declaredKeys } from "../outcomes/keys.ts";
import { githubPulls } from "../outcomes/pulls.ts";
import {
  actionsToken,
  postWithRetries,
  refusedText,
  submitTarget,
  SUBMIT_EXIT,
  type Refusal,
} from "./ci-submit.ts";
import {
  checkSubcommand,
  parseFlags,
  parsedSubcommand,
  runSubcommand,
} from "./subcommands.ts";

export const OUTCOME_USAGE = `Usage:
  nodrail outcome submit --workspace <id> -e <environment> [--churn-days 7] [--since 30d] [--branch <name>] [--url <url>] [--dry-run] [--json]`;

/** What one submission may carry; more go in several, each with its own token. */
export const OUTCOMES_PER_SUBMISSION = 100;
/**
 * The most bytes one submission's body may be: the control plane refuses a
 * larger one (MAX_OUTCOME_BODY_BYTES in apps/web's contracts/v1/outcomes.ts,
 * which its tests hold this to).
 */
export const MAX_SUBMISSION_BYTES = 64 * 1024;
/**
 * Days `--since` must reach past `--churn-days`, so a daily run still reads
 * a PR on the day its churn window passes, even when it runs late.
 */
export const SINCE_PAST_CHURN_DAYS = 2;
const DAY_MS = 86_400_000;

const options = {
  workspace: { type: "string" },
  environment: { type: "string", short: "e" },
  "churn-days": { type: "string" },
  since: { type: "string" },
  branch: { type: "string" },
  url: { type: "string" },
  "dry-run": { type: "boolean" },
  json: { type: "boolean" },
} as const;

/** A whole number of days from `--flag`, within bounds. */
function days(text: string, pattern: RegExp, max: number, flag: string) {
  const match = pattern.exec(text);
  const value = match ? Number(match[1]) : NaN;
  if (!Number.isInteger(value) || value < 1 || value > max)
    throw new UsageError(`${flag} is a number of days from 1 to ${max}.`);
  return value;
}

export function parseOutcomeArgs(rest: string[]) {
  const { values, positionals } = parseFlags(rest, options);
  if (positionals.length) throw new UsageError(OUTCOME_USAGE);
  const churnDays = days(
    values["churn-days"] ?? "7",
    /^(\d{1,2})$/,
    90,
    "--churn-days",
  );
  const sinceDays = days(values.since ?? "30d", /^(\d{1,3})d$/, 365, "--since");
  // Otherwise a PR leaves the read range before its window passes, and its
  // churn (and so whether it survived) is never counted.
  if (sinceDays < churnDays + SINCE_PAST_CHURN_DAYS)
    throw new UsageError(
      `--since must reach at least ${SINCE_PAST_CHURN_DAYS} days past --churn-days (--since ${churnDays + SINCE_PAST_CHURN_DAYS}d or more for --churn-days ${churnDays}), or no PR is read once its churn window passes.`,
    );
  return { values, churnDays, sinceDays };
}

type Input = ReturnType<typeof parseOutcomeArgs>;

/** The repository the job runs for, and the token to read its PRs with. */
function repositoryOf(io: Io) {
  const repository = io.env.GITHUB_REPOSITORY;
  const id = io.env.GITHUB_REPOSITORY_ID;
  if (!repository || !id)
    throw new UsageError(
      "Run this in a GitHub Actions job: GITHUB_REPOSITORY and GITHUB_REPOSITORY_ID name the repository.",
    );
  const token = io.env.GITHUB_TOKEN;
  if (!token)
    throw new UsageError(
      "Set GITHUB_TOKEN to the job's token (`env: GITHUB_TOKEN: ${{ github.token }}`), so the PR each merge came from can be read.",
    );
  return {
    repository,
    id,
    token,
    apiUrl: io.env.GITHUB_API_URL || "https://api.github.com",
  };
}

/**
 * The default branch, as named, else origin's HEAD, else the job's branch
 * (a push to the default branch, or a schedule, runs on it); and what git
 * reads it as here.
 */
function branchOf(git: Git, io: Io, named: string | undefined) {
  const head = git
    .tryRun(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])
    ?.trim();
  const branch =
    named ?? (head?.replace(/^origin\//, "") || io.env.GITHUB_REF_NAME);
  if (!branch) throw new UsageError("Name the default branch with --branch.");
  for (const rev of [`origin/${branch}`, branch])
    if (git.tryRun(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]))
      return { branch, rev };
  throw new CliError(`There is no branch ${branch} in this clone.`);
}

type Answer = Refusal & { stored?: number; ignored?: number };

/**
 * The outcomes as submission bodies, each with at most 100 of them and at
 * most {@link MAX_SUBMISSION_BYTES} once serialized, in order.
 */
export function submissions<Envelope extends object>(
  envelope: Envelope,
  outcomes: Outcome[],
) {
  const bytes = (value: unknown) =>
    Buffer.byteLength(JSON.stringify(value), "utf8");
  const empty = bytes({ ...envelope, outcomes: [] });
  const bodies: (Envelope & { outcomes: Outcome[] })[] = [];
  let held: Outcome[] = [];
  let size = empty;
  for (const each of outcomes) {
    const item = bytes(each);
    // Each item after the first adds a comma too.
    if (
      held.length === OUTCOMES_PER_SUBMISSION ||
      (held.length && size + 1 + item > MAX_SUBMISSION_BYTES)
    ) {
      bodies.push({ ...envelope, outcomes: held });
      held = [];
      size = empty;
    }
    size += item + (held.length ? 1 : 0);
    held.push(each);
  }
  if (held.length) bodies.push({ ...envelope, outcomes: held });
  return bodies;
}

/** Sends each batch with a token of its own: a token is used once. */
async function send(
  io: Io,
  bodies: object[],
  where: { url: string; workspace: string; repository: string; json: boolean },
) {
  const fetcher = io.fetch ?? fetch;
  const total = { stored: 0, ignored: 0 };
  for (const body of bodies) {
    const jwt = await actionsToken(
      io,
      `${where.url}/w/${where.workspace}`,
      fetcher,
    );
    const response = await postWithRetries(io, {
      url: `${where.url}/api/v1/outcomes`,
      jwt,
      body: JSON.stringify(body),
    });
    if ("unreachable" in response) {
      io.err(
        visible(
          `nodrail: couldn't reach ${where.url} to submit PR outcomes: ${response.unreachable}.`,
        ),
      );
      return SUBMIT_EXIT.unreachable;
    }
    const answer = (await response.json().catch(() => null)) as Answer | null;
    if (!response.ok) {
      io.err(visible(refusedText("PR outcomes", response.status, answer)));
      return SUBMIT_EXIT.rejected;
    }
    total.stored += answer?.stored ?? 0;
    total.ignored += answer?.ignored ?? 0;
  }
  if (where.json) io.out(JSON.stringify(total, null, 2));
  else
    io.out(
      visible(
        `Sent PR outcomes of ${where.repository}: ${total.stored} stored, ${total.ignored} already known.`,
      ),
    );
  return SUBMIT_EXIT.stored;
}

async function submit({ values, churnDays, sinceDays }: Input, io: Io) {
  const { workspace, environment } = submitTarget(values, io);
  const repo = repositoryOf(io);
  const git = gitIn(io.cwd);
  if (git.tryRun(["rev-parse", "--is-shallow-repository"])?.trim() === "true")
    throw new CliError(
      "This clone is shallow: check it out with `fetch-depth: 0` so git can read the history.",
    );
  const { branch, rev } = branchOf(git, io, values.branch);
  const now = new Date();
  const since = new Date(now.getTime() - sinceDays * DAY_MS);
  const { outcomes, skipped } = await computeOutcomes({
    git,
    repository: repo.repository,
    rev,
    branch,
    since,
    churnDays,
    now,
    pullsFor: githubPulls({
      fetch: io.fetch ?? fetch,
      apiUrl: repo.apiUrl,
      repository: repo.repository,
      token: repo.token,
      branch,
      since,
    }),
    fetchHead: (pr) =>
      git.tryRun([
        "fetch",
        "--no-tags",
        "--quiet",
        "origin",
        `+refs/pull/${pr}/head:refs/nodrail/pull/${pr}`,
      ]),
  });
  for (const { pr, reason } of skipped)
    io.err(visible(`nodrail: left out PR #${pr}: ${reason}.`));
  const root = git.tryRun(["rev-parse", "--show-toplevel"])?.trim() || io.cwd;
  const declared = declaredKeys(root, (text) => io.err(visible(text)));
  const keyed = outcomes.map((each) => {
    const keys = branchKeys(declared, each.head_branch);
    return keys ? { ...each, keys } : each;
  });
  const bodies = submissions(
    {
      workspace,
      environment,
      repository_id: repo.id,
      repository: repo.repository,
    },
    keyed,
  );
  if (values["dry-run"]) {
    io.out(JSON.stringify(bodies, null, 2));
    return 0;
  }
  if (!bodies.length) {
    io.out(
      `No pull requests merged into ${branch} since ${since.toISOString().slice(0, 10)}; nothing to send.`,
    );
    return SUBMIT_EXIT.stored;
  }
  return send(io, bodies, {
    url: resolveUrl(io.env, values.url),
    workspace,
    repository: repo.repository,
    json: Boolean(values.json),
  });
}

const subcommands = { submit: parsedSubcommand(parseOutcomeArgs, submit) };

export const checkOutcomeArgs = (args: string[]) =>
  checkSubcommand(subcommands, OUTCOME_USAGE, args);

/** `nodrail outcome submit …`; answers its exit code. */
export const outcome = (args: string[], io: Io) =>
  runSubcommand(subcommands, OUTCOME_USAGE, args, io);
