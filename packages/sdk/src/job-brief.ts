// A job's brief: a template with `{{ path }}` placeholders, filled from the
// event that started the job, the job itself and its inputs (saved queries
// read before it starts, job-inputs.ts). Substitution only: no
// expressions, filters or code, and one pass, so a value that holds `{{`
// stays text. Values are untrusted: control characters go, each value is
// cut at MAX_BRIEF_VALUE characters, and a whole brief over MAX_BRIEF is
// refused. A path that leads nowhere is an error, never an empty string.
// Pure: no Node modules.

/** A job's name: it names its runs (`job:<name>:…`) and its workflow file. */
export const JOB_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** What can start a job: a person, a GitHub event, a schedule. */
export const JOB_TRIGGERS = ["manual", "github", "schedule"] as const;
export type JobTriggerKind = (typeof JOB_TRIGGERS)[number];
/** How one attempt of a job ended. */
export const JOB_OUTCOMES = [
  "succeeded",
  "failed",
  "timed_out",
  "stopped",
  "refused",
  "not_started",
] as const;
export type JobOutcome = (typeof JOB_OUTCOMES)[number];

/** A value is cut past this many characters, and says so. */
export const MAX_BRIEF_VALUE = 20_000;
/** A rendered brief is at most this many characters. */
export const MAX_BRIEF = 100_000;

/** What a placeholder may name: the event's fields, the job's own, or an input. */
export const BRIEF_ROOTS = ["event", "job", "inputs"] as const;
/** The job's own fields a brief can name. */
export const JOB_PATHS = ["job.name", "job.trigger"] as const;
/** What a brief can name of an input besides its results: `inputs.<name>.ids`. */
export const INPUT_PARTS = ["ids", "count"] as const;

const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;
const PATH = /^(?:event|job|inputs)(?:\.[A-Za-z0-9_-]{1,64}){1,8}$/;

/**
 * An input as a brief holds it (job-inputs.ts): its results as one block of
 * text, the ids of the records shown in it, one a line, and how many the
 * query returned.
 */
export type RenderedInput = { text: string; ids: string; count: number };

/**
 * What fills a brief: the event as given, the job's name and trigger, and
 * each declared input, read before the brief is filled.
 */
export type BriefScope = {
  event: unknown;
  job: { name: string; trigger: string };
  inputs?: Readonly<Record<string, RenderedInput>>;
};

/** The paths a template names, in order, or why one can't be a path. */
export function placeholders(
  template: string,
): { paths: string[] } | { problem: string } {
  const paths: string[] = [];
  for (const match of template.matchAll(PLACEHOLDER)) {
    const path = match[1]!.trim();
    if (!PATH.test(path))
      return {
        problem: `{{${match[1]}}} isn't a path: write {{ event.<field> }}, {{ job.name }} or {{ inputs.<name> }}, dot-separated, nothing else`,
      };
    const parts = path.split(".");
    if (
      parts[0] === "inputs" &&
      (parts.length > 3 ||
        (parts.length === 3 &&
          !(INPUT_PARTS as readonly string[]).includes(parts[2]!)))
    )
      return {
        problem: `{{ ${path} }}: an input is {{ inputs.<name> }}, {{ inputs.<name>.ids }} or {{ inputs.<name>.count }}`,
      };
    if (
      path.startsWith("job.") &&
      !(JOB_PATHS as readonly string[]).includes(path)
    )
      return {
        problem: `{{ ${path} }}: a job names only ${JOB_PATHS.join(" and ")}`,
      };
    paths.push(path);
  }
  return { paths };
}

/**
 * What marks a host's session as a job's (`nodrail job run` sets it to the
 * job's name): its Claude Code hook then answers an allowed call `allow`,
 * as the session prompts nobody. Only together with the job's run.
 */
export const JOB_MARKER = "NODRAIL_JOB";
/**
 * The random token `nodrail job run` gives each invocation's session; its
 * digest is in the attempt's `run.started`, which the hook matches.
 */
export const JOB_TOKEN = "NODRAIL_JOB_TOKEN";

/**
 * The job a hook's session claims to run, from its environment, or null.
 * A claim only: the hook trusts it once the ledger shows the attempt
 * running with the session's token (job-hook.ts).
 */
export function jobSession(env: Record<string, string | undefined>) {
  const name = env[JOB_MARKER];
  return name !== undefined &&
    JOB_NAME.test(name) &&
    env.NODRAIL_RUN?.startsWith(`job:${name}:`) === true
    ? name
    : null;
}

/** A placeholder that can't be filled; its message names the path. */
export class BriefError extends Error {}

/** The value at a dotted path, own fields only; undefined when there is none. */
function valueAt(scope: BriefScope, path: string): unknown {
  const [root, name, part] = path.split(".");
  if (root === "inputs") {
    const input =
      scope.inputs && Object.hasOwn(scope.inputs, name!)
        ? scope.inputs[name!]
        : undefined;
    if (!input) return undefined;
    return part === "ids"
      ? input.ids
      : part === "count"
        ? input.count
        : input.text;
  }
  let value: unknown = scope;
  for (const part of path.split(".")) {
    if (Array.isArray(value)) {
      if (!/^\d{1,6}$/.test(part)) return undefined;
      value = value[Number(part)];
    } else if (value !== null && typeof value === "object") {
      if (!Object.hasOwn(value, part)) return undefined;
      value = (value as Record<string, unknown>)[part];
    } else return undefined;
  }
  return value;
}

// C0 and C1 controls but tab and newline, the BOM, the bidirectional
// overrides and isolates, and the tag characters: nothing that can move a
// terminal's cursor, reorder what a person reads, or hide text from them.
const CONTROL =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\ufeff\u202a-\u202e\u2066-\u2069\u{e0000}-\u{e007f}]/gu;

/** Untrusted text as a brief holds it: one kind of line break, no controls. */
export function briefText(text: string) {
  return text.replace(/\r\n?/g, "\n").replace(CONTROL, "");
}

/** The first `max` UTF-16 units of `text`, never half a surrogate pair. */
function cutAt(text: string, max: number) {
  const code = text.charCodeAt(max - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

/** One value, as text, cut when it is long; an error when it isn't text. */
function valueText(path: string, value: unknown) {
  if (value === undefined)
    throw new BriefError(
      path.startsWith("inputs.")
        ? `{{ ${path} }} names no input the job declares under brief.inputs`
        : `{{ ${path} }} names nothing in the ${path.split(".")[0]}`,
    );
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return String(value);
  if (typeof value !== "string")
    throw new BriefError(
      `{{ ${path} }} is ${value === null ? "null" : Array.isArray(value) ? "a list" : "an object"}, not text, a number or true/false`,
    );
  const text = briefText(value);
  if (text.length <= MAX_BRIEF_VALUE) return text;
  const kept = cutAt(text, MAX_BRIEF_VALUE);
  return `${kept}\n[cut: ${text.length - kept.length} more characters]`;
}

/**
 * The template with each placeholder replaced by its value, in one pass:
 * what a value holds is never read as a placeholder. Throws a BriefError
 * naming the first path that can't be filled, or when the brief is too long.
 */
export function renderBrief(template: string, scope: BriefScope) {
  const found = placeholders(template);
  if ("problem" in found) throw new BriefError(found.problem);
  const rendered = template.replace(PLACEHOLDER, (_, inner: string) => {
    const path = inner.trim();
    return valueText(path, valueAt(scope, path));
  });
  if (rendered.length > MAX_BRIEF)
    throw new BriefError(
      `The brief is ${rendered.length} characters; at most ${MAX_BRIEF} go to the host`,
    );
  return rendered;
}
