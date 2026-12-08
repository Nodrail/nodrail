// What starts a job that GitHub runs: the GitHub events, as GitHub names
// them and their activity types, and an optional `if`, a plain match of
// event fields against values nodrail.yaml declares. No expressions: the
// workflow nodrail writes turns the match into GitHub's own filter, and
// `nodrail job run` checks the same match again on the event it gets.
// Pure: no Node modules.
import { z } from "zod";

/** The GitHub events a job can start on, each with its activity types. */
export const JOB_GITHUB_ACTIVITIES = {
  issues: [
    "opened",
    "edited",
    "deleted",
    "transferred",
    "pinned",
    "unpinned",
    "closed",
    "reopened",
    "assigned",
    "unassigned",
    "labeled",
    "unlabeled",
    "locked",
    "unlocked",
    "milestoned",
    "demilestoned",
    "typed",
    "untyped",
  ],
  issue_comment: ["created", "edited", "deleted"],
  pull_request: [
    "assigned",
    "unassigned",
    "labeled",
    "unlabeled",
    "opened",
    "edited",
    "closed",
    "reopened",
    "synchronize",
    "converted_to_draft",
    "locked",
    "unlocked",
    "enqueued",
    "dequeued",
    "milestoned",
    "demilestoned",
    "ready_for_review",
    "review_requested",
    "review_request_removed",
    "auto_merge_enabled",
    "auto_merge_disabled",
  ],
  pull_request_review: ["submitted", "edited", "dismissed"],
  workflow_run: ["completed", "requested", "in_progress"],
} as const;

export type JobGithubEvent = keyof typeof JOB_GITHUB_ACTIVITIES;
/** The GitHub events a job can start on, as GitHub names them. */
export const JOB_GITHUB_EVENTS = Object.keys(
  JOB_GITHUB_ACTIVITIES,
) as JobGithubEvent[];

const unique = <T>(items: readonly T[]) => new Set(items).size === items.length;

const activitiesOf = (event: JobGithubEvent) =>
  z
    .array(z.enum(JOB_GITHUB_ACTIVITIES[event]))
    .min(1)
    .refine(unique, "Lists an activity type twice")
    .optional();

/** A field of the event, by dot-separated names: `label.name`. */
export const FILTER_PATH =
  /^[A-Za-z_][A-Za-z0-9_]{0,63}(?:\.[A-Za-z_][A-Za-z0-9_]{0,63}){0,7}$/;

/** A value an event field must hold: text on one line, a whole number, or true/false. */
const filterValue = z.union([
  z
    .string()
    .min(1)
    .max(200)
    // eslint-disable-next-line no-control-regex
    .regex(/^[^\u0000-\u001f\u007f]*$/, "Text on one line")
    // The workflow's filter is GitHub's expression; this would start one.
    .refine((text) => !text.includes("${{"), "No ${{ in a value"),
  z.number().int().min(-1e15).max(1e15),
  z.boolean(),
]);
export type FilterValue = z.infer<typeof filterValue>;

/**
 * Which events start the job, by their fields: each path must hold its
 * value, or one of its values when a list is given. All must match.
 */
export const eventFilter = z
  .record(
    z.string().regex(FILTER_PATH, "A field of the event, such as label.name"),
    z.union([
      filterValue,
      z.array(filterValue).min(1).max(20).refine(unique, "Lists a value twice"),
    ]),
  )
  .refine((filter) => {
    const count = Object.keys(filter).length;
    return count >= 1 && count <= 10;
  }, "Match 1 to 10 fields");
export type EventFilter = z.infer<typeof eventFilter>;

/**
 * GitHub workflow names, for `workflow_run`, each matched exactly: the
 * workflow's filter checks the name of the workflow that ran, per trigger.
 */
const workflowName = z
  .string()
  .min(1)
  .max(100)
  // eslint-disable-next-line no-control-regex
  .regex(/^[^\u0000-\u001f\u007f]*$/, "A workflow's name")
  .regex(/^[^*?[\]]*$/, "A workflow's name, matched exactly: no * ? [ ]")
  .refine((text) => !text.includes("${{"), "No ${{ in a name");

/**
 * GitHub events that start the job (run by `runs_on: github-actions`):
 * each event with the activity types it starts on; `workflows` for
 * `workflow_run`; and `if`, the event fields that must match.
 */
export const githubTrigger = z
  .strictObject({
    issues: activitiesOf("issues"),
    issue_comment: activitiesOf("issue_comment"),
    pull_request: activitiesOf("pull_request"),
    pull_request_review: activitiesOf("pull_request_review"),
    workflow_run: activitiesOf("workflow_run"),
    workflows: z
      .array(workflowName)
      .min(1)
      .max(10)
      .refine(unique, "Lists a workflow twice")
      .optional(),
    if: eventFilter.optional(),
  })
  .superRefine((trigger, context) => {
    if (!githubEvents(trigger).length)
      context.addIssue({
        code: "custom",
        message: "Name a GitHub event, such as issues: [labeled]",
      });
    if (trigger.workflow_run && !trigger.workflows)
      context.addIssue({
        code: "custom",
        path: ["workflows"],
        message:
          "workflow_run needs the workflows whose runs start it: workflows: [CI]",
      });
    if (trigger.workflows && !trigger.workflow_run)
      context.addIssue({
        code: "custom",
        path: ["workflows"],
        message: "workflows names what starts a workflow_run trigger",
      });
  });
export type GithubTrigger = z.infer<typeof githubTrigger>;

/** The events a GitHub trigger names, in GitHub's order. */
export const githubEvents = (trigger: GithubTrigger) =>
  JOB_GITHUB_EVENTS.filter((event) => trigger[event] !== undefined);

/**
 * The value at a dotted path, own fields of objects only. Names are read
 * ignoring case, as GitHub's expressions read properties: the exact name
 * first, else the first field whose name differs only in case.
 */
function fieldAt(event: unknown, path: string): unknown {
  let value = event;
  for (const part of path.split(".")) {
    if (value === null || typeof value !== "object" || Array.isArray(value))
      return undefined;
    const key = Object.hasOwn(value, part)
      ? part
      : Object.keys(value).find(
          (each) => each.toLowerCase() === part.toLowerCase(),
        );
    if (key === undefined) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/** A value as GitHub's `==` turns it into a number when the types differ. */
function asNumber(value: unknown) {
  if (value === null) return 0;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return value;
  if (typeof value === "string")
    return value.trim() === "" ? 0 : Number(value.trim());
  return Number.NaN;
}

/**
 * Whether `found == wanted` in GitHub's expressions, so nodrail takes
 * every event GitHub's filter let through, and no other: a missing field
 * is null; text is compared ignoring case (labels are unique ignoring case
 * too); values of different types are compared as numbers (null and false
 * are 0, `'5'` is 5); an object or a list equals nothing it is compared to.
 */
export function githubEquals(found: unknown, wanted: FilterValue) {
  const value = found === undefined ? null : found;
  if (typeof value === "object" && value !== null) return false;
  if (typeof value === "string" && typeof wanted === "string")
    return value.toUpperCase() === wanted.toUpperCase();
  if (typeof value === typeof wanted) return value === wanted;
  return asNumber(value) === asNumber(wanted);
}

/** Whether the event holds what each of the filter's fields asks. */
export function filterMatches(filter: EventFilter, event: unknown) {
  return Object.entries(filter).every(([path, wanted]) => {
    const found = fieldAt(event, path);
    const values = Array.isArray(wanted) ? wanted : [wanted];
    return values.some((value) => githubEquals(found, value));
  });
}

/**
 * The `author_association` values a gate may keep an event to: the
 * repository's owner, a member of the organization that owns it (whatever
 * their access to this repository), and a collaborator someone invited
 * (who may only read it). People the repository chose, not people with
 * write access: narrow the list where that matters.
 */
export const TRUSTED_AUTHORS = ["OWNER", "MEMBER", "COLLABORATOR"] as const;

/**
 * The `if` field that keeps each event to people the repository trusts,
 * and the values it may hold. `pull_request` has none: a pull request from
 * this repository's own branches is from someone who can push to it, and
 * one from a fork gets no secrets. `workflow_run` has none either: its
 * gate is built in (`SAME_REPOSITORY`, `WORKFLOW_RUN_EVENTS`).
 */
export const AUTHOR_GATES: Partial<
  Record<JobGithubEvent, { path: string; allowed: readonly FilterValue[] }>
> = {
  issues: { path: "issue.author_association", allowed: TRUSTED_AUTHORS },
  issue_comment: {
    path: "comment.author_association",
    allowed: TRUSTED_AUTHORS,
  },
  pull_request_review: {
    path: "review.author_association",
    allowed: TRUSTED_AUTHORS,
  },
};

/**
 * Where an event names the repository its code came from: a run of
 * another workflow, a pull request. The same as `github.repository` means
 * this repository's own branches, which only people who can push to it
 * write; a fork's, or a deleted fork's (null), is not.
 */
export const SAME_REPOSITORY = {
  workflow_run: "workflow_run.head_repository.full_name",
  pull_request: "pull_request.head.repo.full_name",
  pull_request_review: "pull_request.head.repo.full_name",
} as const;

/**
 * The events whose workflow runs a `workflow_run` trigger takes: started
 * by a push, a pull request (from this repository, as above), a schedule,
 * a person's dispatch or the merge queue. A workflow that runs on an
 * issue, a comment or `pull_request_target` runs on this repository's
 * branch for whoever sent it, so its runs aren't taken.
 */
export const WORKFLOW_RUN_EVENTS = [
  "push",
  "pull_request",
  "schedule",
  "workflow_dispatch",
  "merge_group",
] as const;

/** What a job's own declarations add to every trigger: see `jobGates`. */
export type JobGates = {
  /** `github: { outsiders: true }`: the built-in gates are off. */
  outsiders: boolean;
  /** Whether the job needs secrets, which a fork's pull request has none of. */
  secrets: boolean;
};

/**
 * The checks a job adds to an event, beyond its triggers: a `workflow_run`
 * only of this repository's branches and of the events above (unless
 * outsiders may start it), and, when the job needs secrets, a pull request
 * only from this repository. Each is the event field and what it must be.
 */
export function jobGates(event: string, gates: JobGates) {
  if (event === "workflow_run" && !gates.outsiders)
    return {
      repository: SAME_REPOSITORY.workflow_run,
      events: WORKFLOW_RUN_EVENTS,
    };
  if (event === "pull_request" || event === "pull_request_review")
    return gates.secrets ? { repository: SAME_REPOSITORY[event] } : {};
  return {};
}

/**
 * Why the event fails the job's built-in gates, or null. Strict, unlike
 * `if`: a missing or null repository is refused, and it must be the
 * repository the workflow runs in (`GITHUB_REPOSITORY`).
 */
function gateProblem(
  name: string,
  event: unknown,
  gates: JobGates & { repository: string | null },
) {
  const gate = jobGates(name, gates);
  if (gate.repository) {
    const from = fieldAt(event, gate.repository);
    if (!gates.repository)
      return "GITHUB_REPOSITORY isn't set, so where its code came from can't be checked";
    if (
      typeof from !== "string" ||
      from.toLowerCase() !== gates.repository.toLowerCase()
    )
      return `its ${gate.repository} is ${typeof from === "string" ? from : "missing"}, not ${gates.repository}`;
  }
  if (gate.events) {
    const started = fieldAt(event, "workflow_run.event");
    if (
      typeof started !== "string" ||
      !(gate.events as readonly string[]).includes(started)
    )
      return `the run it follows was started by ${typeof started === "string" ? started : "an unknown event"}, not ${gate.events.join(", ")}`;
  }
  return null;
}

/** Whether a filter keeps `path` to values among `allowed`. */
function restricts(
  filter: EventFilter | undefined,
  gate: { path: string; allowed: readonly FilterValue[] },
) {
  const wanted = filter?.[gate.path];
  if (wanted === undefined) return false;
  return (Array.isArray(wanted) ? wanted : [wanted]).every((value) =>
    gate.allowed.some((allowed) =>
      typeof allowed === "string" && typeof value === "string"
        ? allowed.toUpperCase() === value.toUpperCase()
        : allowed === value,
    ),
  );
}

/**
 * Why a GitHub trigger lets anyone start the job, or nothing: on a public
 * repository anyone can open an issue, comment or review, and the job would run with the repository's secrets and token
 * on a brief they wrote. A trigger is kept to trusted people by its `if`
 * (the author's association), or, for `issues: [labeled]` alone, by a
 * label it names: labelling needs triage rights.
 */
export function outsiderProblems(trigger: GithubTrigger) {
  return githubEvents(trigger).flatMap((event) => {
    const gate = AUTHOR_GATES[event];
    if (!gate || restricts(trigger.if, gate)) return [];
    const types = trigger[event] as readonly string[];
    if (
      event === "issues" &&
      types.every((type) => type === "labeled") &&
      trigger.if?.["label.name"] !== undefined
    )
      return [];
    const value =
      gate.allowed.length > 1
        ? `[${gate.allowed.join(", ")}]`
        : String(gate.allowed[0]);
    return [
      `Anyone can send ${event} (${types.join(", ")}) on a public repository, and the job would run with its secrets on what they wrote: add if: { ${gate.path}: ${value} }${event === "issues" ? ", or start it on labeled with a label.name" : ""}, or say github: { outsiders: true }`,
    ];
  });
}

/** The filter as a person reads it: `label.name is agent`. */
export const filterText = (filter: EventFilter) =>
  Object.entries(filter)
    .map(([path, wanted]) =>
      Array.isArray(wanted)
        ? `${path} is one of ${wanted.join(", ")}`
        : `${path} is ${wanted}`,
    )
    .join(" and ");

/** What GitHub calls the event a `manual` and a `schedule` trigger start on. */
export const GITHUB_MANUAL = "workflow_dispatch";
export const GITHUB_SCHEDULE = "schedule";

type Triggers = readonly {
  manual?: object;
  github?: GithubTrigger;
  schedule?: object;
}[];

/**
 * Which kind of the job's triggers a GitHub event starts, or why none
 * does: `workflow_dispatch` is `manual`, `schedule` is `schedule`, and a
 * GitHub event starts a `github` trigger that names it, with the event's
 * activity type among its own and its `if` matching.
 */
export function triggerFor(
  on: Triggers,
  delivery: { name: string; event: unknown },
  gates: JobGates & { repository: string | null },
): { kind: "manual" | "github" | "schedule" } | { problem: string } {
  const { name, event } = delivery;
  if (name === GITHUB_MANUAL)
    return on.some((each) => each.manual)
      ? { kind: "manual" }
      : { problem: "it has no manual trigger, which workflow_dispatch is" };
  if (name === GITHUB_SCHEDULE)
    return on.some((each) => each.schedule)
      ? { kind: "schedule" }
      : { problem: "it has no schedule trigger" };
  if (!(JOB_GITHUB_EVENTS as readonly string[]).includes(name))
    return { problem: `no trigger of it starts on ${name}` };
  const action = fieldAt(event, "action");
  const named = on.flatMap((each) => {
    const types = each.github?.[name as JobGithubEvent];
    return types
      ? [{ types: types as readonly string[], github: each.github! }]
      : [];
  });
  if (!named.length) return { problem: `no trigger of it starts on ${name}` };
  const gated = gateProblem(name, event, gates);
  if (gated) return { problem: gated };
  const typed = named.filter(
    (each) => typeof action === "string" && each.types.includes(action),
  );
  if (!typed.length)
    return {
      problem: `no trigger of it starts on ${name} ${typeof action === "string" ? action : "without an activity type"}`,
    };
  // Each workflow_run trigger takes only the runs of the workflows it names.
  const ran = fieldAt(event, "workflow.name");
  const from = typed.filter(
    (each) =>
      name !== "workflow_run" ||
      (each.github.workflows ?? []).some((workflow) =>
        githubEquals(ran, workflow),
      ),
  );
  if (!from.length)
    return {
      problem: `no trigger of it starts on a run of ${typeof ran === "string" ? ran : "an unnamed workflow"}`,
    };
  return from.some(
    (each) => !each.github.if || filterMatches(each.github.if, event),
  )
    ? { kind: "github" }
    : {
        problem: `the ${name} event doesn't match its if: ${from
          .flatMap((each) =>
            each.github.if ? [filterText(each.github.if)] : [],
          )
          .join(", or ")}`,
      };
}
