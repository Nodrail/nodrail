// The GitHub Actions workflow of a `runs_on: github-actions` job, which
// `nodrail apply` writes and owns like any setup file. GitHub is the event
// engine: the job's triggers become the workflow's own `on:`, and its `if`
// GitHub's job filter. The workflow sets the host up as `apply` does on a
// machine, then runs `nodrail job run`, which checks the event again and
// runs the job as it would here. Nothing from the event is ever written
// into a `run:` script: the event reaches nodrail as a file
// ($GITHUB_EVENT_PATH), so no event text can become a command. In a
// connected project, two reporting jobs around it send the lifecycle with
// their OIDC tokens (workflow-report.ts); the agent's job has none.
import {
  GITHUB_MANUAL,
  GITHUB_SCHEDULE,
  githubEvents,
  jobGates,
  jobWorkflowPath,
  CLOUD_INPUT_TOKEN,
  readsCloud,
  workflowMinutes,
  type EventFilter,
  type FilterValue,
  type GithubTrigger,
  type JobGates,
  type ProjectSetup,
  type SetupJob,
} from "@nodrail/sdk/yaml";
import type { DesiredFile } from "../setup/team-files.ts";
import { CHECKOUT, ON_PATH, quoted, setupSteps } from "./workflow-parts.ts";
import { reportingJob } from "./workflow-report.ts";

export { WORKFLOW_ACTIONS } from "./workflow-parts.ts";

/** The host's npm package, and the version installed when `tested:` names none. */
export const HOST_PACKAGES = {
  "claude-code": {
    name: "@anthropic-ai/claude-code",
    version: "2.1.328",
    bin: "claude",
  },
} as const;
/** The Node major the workflow sets up when `tested: node` names none. */
export const DEFAULT_NODE = "22";

/** What GitHub permissions mean for a job, as the workflow says it. */
const PERMISSION_WHY = {
  contents: "the repository's files",
  issues: "issues and their comments",
  "pull-requests": "pull requests",
};

/** A value as a GitHub expression literal. */
const literal = (value: FilterValue) =>
  typeof value === "string"
    ? `'${value.replaceAll("'", "''")}'`
    : String(value);

/** An event field as a GitHub expression: `label.name` is `github.event.label.name`. */
const eventField = (path: string) => `github.event.${path}`;

/** One field's match, as GitHub's expression for it. */
function matchExpression(path: string, wanted: FilterValue | FilterValue[]) {
  const values = Array.isArray(wanted) ? wanted : [wanted];
  const each = values.map(
    (value) => `${eventField(path)} == ${literal(value)}`,
  );
  return each.length === 1 ? each[0]! : `(${each.join(" || ")})`;
}

const filterExpression = (filter: EventFilter) =>
  Object.entries(filter).map(([path, wanted]) => matchExpression(path, wanted));

const anyOf = (each: string[]) =>
  each.length === 1 ? each[0]! : `(${each.join(" || ")})`;

/** A job's built-in gates, from what it declares. */
export const gatesOf = (job: SetupJob): JobGates => ({
  outsiders: job.github?.outsiders === true,
  // The token a Cloud input is read with is a secret too.
  secrets: (job.secrets ?? []).length > 0 || readsCloud(job),
});

/**
 * What an event of a trigger must also be, beyond its name and activity
 * type: a run of a workflow the trigger names (GitHub's `on:` takes the
 * runs of every trigger's workflows), and the job's built-in gates
 * (`jobGates`): code from this repository's own branches, compared by
 * name with the repository the workflow runs in, which a fork's, or a
 * deleted fork's null, never is; and a workflow run started by an event
 * only people who can push send.
 */
function eventChecks(trigger: GithubTrigger, event: string, gates: JobGates) {
  const gate = jobGates(event, gates);
  return [
    ...(event === "workflow_run"
      ? [
          anyOf(
            trigger.workflows!.map(
              (name) => `github.event.workflow.name == ${literal(name)}`,
            ),
          ),
        ]
      : []),
    ...(gate.repository
      ? [`github.event.${gate.repository} == github.repository`]
      : []),
    ...(gate.events
      ? [
          anyOf(
            gate.events.map(
              (name) => `github.event.workflow_run.event == ${literal(name)}`,
            ),
          ),
        ]
      : []),
  ];
}

/** One GitHub trigger, as the condition that it started the run. */
function githubCondition(trigger: GithubTrigger, gates: JobGates) {
  const events = githubEvents(trigger).map((event) => {
    const actions = trigger[event]!.map(
      (type) => `github.event.action == ${literal(type)}`,
    );
    return `(${[
      `github.event_name == ${literal(event)}`,
      anyOf(actions),
      ...eventChecks(trigger, event, gates),
    ].join(" && ")})`;
  });
  const which = anyOf(events);
  return trigger.if
    ? `(${[which, ...filterExpression(trigger.if)].join(" && ")})`
    : which;
}

/**
 * The job's filter for GitHub, or null when `on:` alone says it: any of
 * the triggers, each as its events and activity types, the workflows it
 * names, a skip of forks' pull requests when the job needs secrets, and
 * its `if`.
 */
function jobCondition(job: SetupJob) {
  const gates = gatesOf(job);
  const needed = job.on.some(
    ({ github }) =>
      github &&
      (github.if ||
        githubEvents(github).some(
          (event) => eventChecks(github, event, gates).length,
        )),
  );
  if (!needed) return null;
  return job.on
    .map((each) =>
      each.manual
        ? `github.event_name == ${literal(GITHUB_MANUAL)}`
        : each.schedule
          ? `github.event_name == ${literal(GITHUB_SCHEDULE)}`
          : githubCondition(each.github!, gates),
    )
    .join(" || ");
}

/** Events zizmor reads as running a fork's code with the base's secrets. */
const DANGEROUS = new Set(["issue_comment", "workflow_run"]);

/** The job's triggers merged by GitHub event, as GitHub's `on:` takes them. */
function mergedTriggers(job: SetupJob) {
  const types = new Map<string, Set<string>>();
  const workflows = new Set<string>();
  const crons = new Set<string>();
  for (const each of job.on) {
    if (each.schedule) crons.add(each.schedule.cron.trim());
    for (const event of each.github ? githubEvents(each.github) : []) {
      const set = types.get(event) ?? new Set<string>();
      for (const type of each.github![event]!) set.add(type);
      types.set(event, set);
    }
    for (const name of each.github?.workflows ?? []) workflows.add(name);
  }
  return {
    types,
    workflows,
    crons,
    manual: job.on.some((each) => each.manual),
  };
}

/** The workflow's `on:`. */
function onLines(job: SetupJob) {
  const { types, workflows, crons, manual } = mergedTriggers(job);
  const lines = ["on:"];
  for (const [event, set] of types) {
    // GitHub runs these in the base repository's context, with its
    // secrets, even for a fork's pull request or an outsider's comment.
    // What makes that dangerous is running the fork's code; this checks
    // out the default branch and runs nothing the event brings. What it
    // reads of the event is untrusted brief text, which the policy hook
    // holds the agent to; an `if` can keep it to members' comments.
    const ignore = DANGEROUS.has(event)
      ? " # zizmor: ignore[dangerous-triggers]"
      : "";
    lines.push(`  ${event}:${ignore}`);
    if (event === "workflow_run")
      lines.push(`    workflows: [${[...workflows].map(quoted).join(", ")}]`);
    lines.push(`    types: [${[...set].join(", ")}]`);
  }
  if (crons.size) lines.push("  schedule:");
  for (const cron of crons) lines.push(`    - cron: ${quoted(cron)}`);
  if (manual) lines.push(`  ${GITHUB_MANUAL}:`);
  return lines;
}

const SEGMENT = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** A brief path as a GitHub expression, or null when GitHub has no such value. */
function pathExpression(path: string) {
  const [root, ...parts] = path.split(".");
  if (root === "job")
    return parts[0] === "trigger" ? "github.event_name" : null;
  return parts.reduce(
    (expression, part) =>
      SEGMENT.test(part)
        ? `${expression}.${part}`
        : /^\d+$/.test(part)
          ? `${expression}[${part}]`
          : `${expression}['${part}']`,
    "github.event",
  );
}

/** Text a group can hold as it is: what a key value may hold. */
const GROUP_TEXT = /^[A-Za-z0-9_.:#@+ -]*$/;

/**
 * A field's template as part of a concurrency group, or null when it
 * can't be one: its text as it is, its placeholders as GitHub's own value.
 */
function groupPart(job: SetupJob, template: string) {
  let part = "";
  let at = 0;
  for (const match of template.trim().matchAll(/\{\{([^{}]*)\}\}/g)) {
    const text = template.trim().slice(at, match.index);
    if (!GROUP_TEXT.test(text)) return null;
    const path = match[1]!.trim();
    const expression = path === "job.name" ? null : pathExpression(path);
    part += text + (path === "job.name" ? job.name : `\${{ ${expression} }}`);
    at = match.index + match[0].length;
  }
  const rest = template.trim().slice(at);
  return GROUP_TEXT.test(rest) ? part + rest : null;
}

/**
 * The workflow's concurrency group: the job and its fields' values, so
 * runs of one job on one key value wait for each other, as the key's run
 * limits hold them on one machine (each runner has its own ledger). A job
 * without fields runs one at a time.
 */
function concurrencyGroup(job: SetupJob) {
  const parts = Object.values(job.brief.fields ?? {}).map((template) =>
    groupPart(job, template),
  );
  const keyed = parts.length && parts.every((part) => part !== null);
  return keyed
    ? `nodrail-job-${job.name}-${parts.join("-")}`
    : `nodrail-job-${job.name}`;
}

/**
 * The token's permissions: reading the code, and what the job declares.
 * Never `id-token`: in a connected project, the reporting jobs around it
 * hold the OIDC tokens (workflow-report.ts).
 */
function permissionLines(job: SetupJob) {
  const declared = job.github?.permissions ?? {};
  const contents = declared.contents ?? "read";
  const lines = [
    `      contents: ${contents} # ${PERMISSION_WHY.contents}: checked out${contents === "write" ? "; write as the job declares" : ""}`,
  ];
  for (const scope of ["issues", "pull-requests"] as const) {
    const level = declared[scope];
    if (level)
      lines.push(
        `      ${scope}: ${level} # ${PERMISSION_WHY[scope]}, as the job declares`,
      );
  }
  return lines;
}

/** Whether the project is connected to a control plane that decides. */
const connectedTo = (setup: Pick<ProjectSetup, "connect">) =>
  setup.connect?.decide === "cloud";

/** Whether the job's token may write anything: the agent then gets it. */
const writes = (job: SetupJob) =>
  Object.values(job.github?.permissions ?? {}).includes("write");

/**
 * The secrets, by name, as a step's env. They are the repository's (or
 * organization's) secrets: the workflow names no GitHub environment, which
 * a private repository on GitHub's free plan doesn't have.
 */
const secretLines = (job: SetupJob) =>
  [
    ...(job.secrets ?? []),
    // What a `source: cloud` input is read with: `nodrail job run` keeps
    // it from the agent unless the job lists it under secrets.
    ...(readsCloud(job) && !(job.secrets ?? []).includes(CLOUD_INPUT_TOKEN)
      ? [CLOUD_INPUT_TOKEN]
      : []),
  ].map(
    (name) =>
      `          ${name}: \${{ secrets.${name} }} # zizmor: ignore[secrets-outside-env]`,
  );

/** The versions the workflow installs: `tested:` where it names them. */
export function workflowVersions(
  job: SetupJob,
  tested: ProjectSetup["tested"],
) {
  const host = HOST_PACKAGES[job.host as keyof typeof HOST_PACKAGES];
  return {
    node: tested?.node ?? DEFAULT_NODE,
    host: {
      name: host.name,
      version: tested?.[job.host] ?? host.version,
      bin: host.bin,
    },
  };
}

/**
 * For a job that may write the repository's contents: git pushes with the
 * job's own token, as gh hands it to git (`gh auth setup-git`), set up here
 * rather than by the agent, so no rule has to let an agent change git's
 * credentials. The checkout keeps no credential; the token is the one the
 * agent's step already has (GH_TOKEN), which ends with the job.
 */
const PUSH_CREDENTIAL = [
  "      - name: Let git push with the job's token",
  "        env:",
  "          GH_TOKEN: ${{ github.token }}",
  "        run: gh auth setup-git",
];

/**
 * The job that runs the agent. In a connected project it comes after the
 * start's job (unless that one was skipped: the job's filter is there),
 * and tells the end's job the outcome and exit code `nodrail job run`
 * reported, as hints.
 */
function agentJob(
  job: SetupJob,
  input: { connected: boolean; condition: string | null; setup: string[] },
) {
  const { connected, condition } = input;
  const secrets = secretLines(job);
  const env = (extra: string[] = []) =>
    secrets.length || extra.length
      ? ["        env:", ...secrets, ...extra]
      : [];
  return [
    "  run:",
    `    name: ${quoted(`nodrail job run ${job.name}`)}`,
    ...(connected
      ? [
          "    needs: started",
          `    if: ${quoted("!cancelled() && needs.started.result != 'skipped'")}`,
        ]
      : condition
        ? [`    if: ${quoted(condition)}`]
        : []),
    // On the job, after its if: an event the filter skips never takes
    // the place of a run waiting in the group.
    "    concurrency:",
    `      group: ${quoted(concurrencyGroup(job))}`,
    "      cancel-in-progress: false",
    "    runs-on: ubuntu-latest",
    `    timeout-minutes: ${workflowMinutes(job)}`,
    "    permissions:",
    ...permissionLines(job),
    ...(connected
      ? [
          "    outputs:",
          "      outcome: ${{ steps.job.outputs.outcome }}",
          "      exit_code: ${{ steps.job.outputs.exit_code }}",
        ]
      : []),
    "    steps:",
    ...CHECKOUT,
    ...input.setup,
    "      - name: Set up the team",
    ...env(),
    "        run: |",
    `          ${ON_PATH}`,
    `          nodrail apply --runtime ${job.host} --yes`,
    ...(job.github?.permissions?.contents === "write" ? PUSH_CREDENTIAL : []),
    "      - name: Run the job",
    ...(connected ? ["        id: job"] : []),
    ...env(writes(job) ? ["          GH_TOKEN: ${{ github.token }}"] : []),
    "        run: |",
    `          ${ON_PATH}`,
    `          nodrail job run ${job.name} --event "$GITHUB_EVENT_PATH" --github-event "$GITHUB_EVENT_NAME"`,
  ];
}

/** The workflow file of one job, as `nodrail` at `version` runs it. */
export function jobWorkflow(
  job: SetupJob,
  setup: Pick<ProjectSetup, "tested" | "connect">,
  version: string,
): DesiredFile {
  const versions = workflowVersions(job, setup.tested);
  const connected = connectedTo(setup);
  const condition = jobCondition(job);
  const reporting = { name: job.name, condition, node: versions.node, version };
  const text = [
    `# Written by nodrail apply for job ${job.name} in nodrail.yaml. Don't edit it:`,
    "# change the job, run nodrail policy lock, then nodrail apply.",
    `name: ${quoted(`nodrail job ${job.name}`)}`,
    "",
    ...onLines(job),
    "",
    "permissions: {}",
    "",
    "jobs:",
    ...(connected ? reportingJob("started", reporting) : []),
    ...agentJob(job, {
      connected,
      condition,
      setup: setupSteps(versions.node, version, versions.host),
    }),
    ...(connected ? reportingJob("finished", reporting) : []),
    "",
  ].join("\n");
  return {
    path: jobWorkflowPath(job.name),
    content: Buffer.from(text),
    why: `the GitHub Actions workflow of job ${job.name}`,
  };
}

/** Every `runs_on: github-actions` job's workflow. */
export const jobWorkflows = (
  setup: Pick<ProjectSetup, "jobs" | "tested" | "connect">,
  version: string,
) =>
  setup.jobs
    .filter((job) => job.runs_on === "github-actions")
    .map((job) => jobWorkflow(job, setup, version));
