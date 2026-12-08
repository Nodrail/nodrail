// What differs between a job's runners, for `nodrail job run`: what
// started the run, what starts an attempt (the host headless, or a
// `command` job's launcher, and what that launcher is told), and how an
// attempt's end reads as an outcome.
import type { Environment } from "@nodrail/sdk/ledger";
import type { KeyValues, PolicyDocument } from "@nodrail/sdk";
import {
  CLOUD_INPUT_TOKEN,
  JOB_TOKEN,
  jobWorkflowPath,
  readsCloud,
  triggerFor,
  triggerKind,
  type JobOutcome,
  type JobTriggerKind,
  type SetupJob,
} from "@nodrail/sdk/yaml";
import type { Command } from "../context.ts";
import { CliError } from "../io.ts";
import { codexReadOnly, hostCommand, type Attempt } from "./launch.ts";
import { gatesOf } from "./workflow.ts";
import { launcher } from "../setup/launcher.ts";

/**
 * The outcome a `command` job's launcher reports by its exit code: the
 * codes `nodrail job run` itself exits with, so a launcher that runs it
 * on the other side passes its outcome on; any other code is `failed`.
 */
export const LAUNCHER_EXIT: Record<number, JobOutcome> = {
  0: "succeeded",
  3: "refused",
  4: "not_started",
  124: "timed_out",
};

/** The JSON a `command` job's launcher gets in its environment. */
export const JOB_INFO = "NODRAIL_JOB_INFO";

/**
 * What started this run: a person or CI (`manual`), or, in a
 * `github-actions` job's workflow, the GitHub event it names with
 * `--github-event`, which must start one of the job's triggers. Such a
 * job runs in its workflow only; `--dry-run` shows it anywhere.
 */
export function triggerOf(
  command: Command,
  job: SetupJob,
  event: object,
): JobTriggerKind {
  const { io, values } = command;
  const github = values["github-event"];
  if (
    job.runs_on === "github-actions" &&
    !values["dry-run"] &&
    io.env.GITHUB_ACTIONS !== "true"
  )
    throw new CliError(
      `Job ${job.name} runs on GitHub Actions, in ${jobWorkflowPath(job.name)}: start it there${job.on.some((each) => each.manual) ? ` (gh workflow run nodrail-job-${job.name}.yml)` : ""}, or see it here with --dry-run.`,
    );
  if (github === undefined) {
    if (!job.on.some((each) => triggerKind(each) === "manual"))
      throw new CliError(
        `Job ${job.name} has no manual trigger, so nodrail job run doesn't start it; add - manual: {} to its on.`,
      );
    return "manual";
  }
  if (job.runs_on !== "github-actions")
    throw new CliError(
      `--github-event is for a runs_on: github-actions job's workflow; job ${job.name} runs on ${job.runs_on}.`,
    );
  const found = triggerFor(
    job.on,
    { name: github, event },
    { ...gatesOf(job), repository: io.env.GITHUB_REPOSITORY || null },
  );
  if ("problem" in found)
    throw new CliError(
      `The ${github} event doesn't start job ${job.name}: ${found.problem}.`,
    );
  return found.kind;
}

/**
 * How an attempt ended: what nodrail saw first (it couldn't start it, its
 * timeout, an interrupt or a stop, a run limit's refusal), then the exit
 * code: a host's is 0 or not, a launcher's says its outcome.
 */
export const outcomeOf = (
  attempt: Attempt,
  seen: {
    stopped: boolean;
    limited: boolean;
    launcher: boolean;
    tampered?: boolean;
  },
): JobOutcome =>
  attempt.error !== undefined && attempt.exitCode === null && !attempt.timedOut
    ? "not_started"
    : seen.tampered
      ? "failed"
      : attempt.timedOut
        ? "timed_out"
        : attempt.interrupted || seen.stopped
          ? "stopped"
          : seen.limited
            ? "refused"
            : seen.launcher && attempt.exitCode !== null
              ? (LAUNCHER_EXIT[attempt.exitCode] ?? "failed")
              : attempt.exitCode === 0
                ? "succeeded"
                : "failed";

/** Why an attempt ended as it did, for a person. */
export function whyOf(
  ended: Attempt,
  outcome: JobOutcome,
  job: Pick<SetupJob, "timeout_minutes" | "runs_on">,
) {
  const what = job.runs_on === "command" ? "the launcher" : "the host";
  if (ended.error) return ended.error;
  if (outcome === "timed_out")
    return ended.timedOut
      ? `it ran past ${job.timeout_minutes} min and was ended`
      : `${what} exited with ${ended.exitCode}: it timed out`;
  if (outcome === "failed")
    return `${what} exited with ${ended.exitCode ?? "a signal"}`;
  if (outcome === "not_started")
    return `${what} exited with ${ended.exitCode}: it couldn't start`;
  if (outcome === "refused")
    return job.runs_on === "command"
      ? `${what} exited with ${ended.exitCode}: a run limit refused it`
      : "a run limit refused its calls while it ran (see nodrail-policy runs show)";
  if (outcome === "stopped")
    return ended.interrupted
      ? "interrupted, so the host was ended"
      : "the run was stopped while it ran";
  return "";
}

/**
 * What starts an attempt: the host headless, or a `command` job's
 * launcher, as its argument list (no shell reads it). The host gets the
 * checks server (`checksServer`) only when it can be of use and is safe
 * to give: the locked nodrail.yaml declares checks, a rule allows some
 * agent `tool: checks` (an agent reaches the server only through one, and
 * only the server records runtime-observed evidence), and the host isn't
 * Codex in a read-only sandbox, which the server, running outside it,
 * would get around.
 */
export function starter(
  command: Command,
  job: SetupJob,
  declared: { checks: boolean; document?: PolicyDocument } = {
    checks: false,
  },
) {
  if (job.runs_on === "command") {
    const [program, ...args] = job.command!;
    return { command: program!, args };
  }
  const readOnly = codexReadOnly(
    command.io.cwd,
    command.io.home,
    command.io.env,
  );
  const host = hostCommand(job.host, { readOnly });
  const serve =
    declared.checks &&
    !(job.host === "codex" && readOnly) &&
    allowsChecks(declared.document);
  if (!serve) return host;
  // Codex reads its prompt from the last argument, `-`.
  const at = job.host === "codex" ? host.args.length - 1 : host.args.length;
  return {
    ...host,
    args: [
      ...host.args.slice(0, at),
      ...checksServer(job.host),
      ...host.args.slice(at),
    ],
  };
}

/** Whether some rule allows an agent the checks server's tools. */
const allowsChecks = (document: PolicyDocument | undefined) =>
  document?.rules.some(
    (rule) => rule.effect === "allow" && rule.toolKey === CHECKS_SERVER,
  ) ?? false;

/** The MCP server a job's host gets the declared checks from, by name. */
export const CHECKS_SERVER = "checks";

/**
 * The check runner (`nodrail mcp --allow-checks`, this very nodrail) as an
 * MCP server of the job's host, for this launch only, in a project that
 * declares `checks:`: a headless host has nobody to add it, and a fresh
 * runner has no person's config. It runs only the checks the locked
 * nodrail.yaml declares, by name; the policy decides which agent may call
 * it (`tool: checks`). Claude Code takes it with `--mcp-config`, beside the
 * project's own servers; Codex with `--config mcp_servers.checks.*`.
 */
export function checksServer(host: SetupJob["host"]) {
  const server = {
    command: launcher.command,
    args: [...launcher.args, "mcp", "--allow-checks"],
  };
  // One word with its value (`--mcp-config=`): the flag takes several
  // values, and one written apart would take the words after it too.
  return host === "claude-code"
    ? [
        `--mcp-config=${JSON.stringify({
          mcpServers: { [CHECKS_SERVER]: { type: "stdio", ...server } },
        })}`,
      ]
    : [
        "--config",
        `mcp_servers.${CHECKS_SERVER}.command=${JSON.stringify(server.command)}`,
        "--config",
        `mcp_servers.${CHECKS_SERVER}.args=${JSON.stringify(server.args)}`,
      ];
}

/**
 * What a `command` job's launcher is told of the run, as JSON in its
 * environment: everything but the brief, which is on its stdin.
 */
export const jobInfo = (
  job: SetupJob,
  prepared: { run: string; trigger: JobTriggerKind; keys: KeyValues },
  invocation: string,
) =>
  JSON.stringify({
    job: job.name,
    run: prepared.run,
    trigger: prepared.trigger,
    invocation,
    host: job.host,
    ...(job.agent !== undefined ? { agent: job.agent } : { team: job.team }),
    keys: prepared.keys,
    timeout_minutes: job.timeout_minutes,
  });

/**
 * What the host never gets: a job token, which only `nodrail job run`
 * sets, and GitHub's means to ask for an OIDC token. The workflow nodrail
 * writes gives the agent's job no `id-token`, as anything there could
 * read it from the runner (the reporting jobs hold it): this only keeps
 * a token a hand-written workflow grants from the host's environment,
 * which isn't a boundary against code running as the same user.
 */
const RUNNER_ONLY = [
  JOB_TOKEN,
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
];

/**
 * The environment without a job token it came with, or GitHub's OIDC
 * request; and, for a job whose inputs read Cloud, without the token they
 * were read with, unless the job lists it under `secrets` for the agent.
 */
export function withoutToken(
  env: Environment,
  platform: NodeJS.Platform = process.platform,
  job?: Pick<SetupJob, "brief" | "secrets">,
) {
  const withheld = [
    ...RUNNER_ONLY,
    ...(job &&
    readsCloud(job) &&
    !(job.secrets ?? []).includes(CLOUD_INPUT_TOKEN)
      ? [CLOUD_INPUT_TOKEN]
      : []),
  ];
  // Windows reads a variable's name in any case: each spelling goes.
  const token = (name: string) =>
    withheld.includes(platform === "win32" ? name.toUpperCase() : name);
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !token(name)),
  ) as Environment;
}
