import "server-only";
import { createHash } from "node:crypto";
import {
  sessionRef,
  type LogRecordPoint,
  type MetricPoint,
  type ReceivedLogs,
  type ReceivedMetrics,
} from "@nodrail/sdk";
import {
  AGENT_NAME_PATTERN,
  MAX_SESSION_ID_LENGTH,
  MODEL_PATTERN,
} from "@/contracts/v1/telemetry";
import {
  TOKEN_TYPES,
  type AgentScope,
  type CostSource,
  type TokenType,
} from "@/contracts/v1/usage";
import { estimateCost } from "./prices";

/**
 * What of the agents' own telemetry Nodrail keeps: Claude Code's cost and
 * token counters, its `api_request` events, and Codex's completed
 * responses. Everything else is dropped without being counted. A kept
 * point becomes only the columns below: the model, which agent (main,
 * subagent or auxiliary, and the subagent type), the token type, the
 * amount and the window. An event that says no cost gets one estimated
 * from its tokens and the model's list price at the tier it asked for
 * (prices.ts), when there is one; else its tokens are marked unpriced.
 * The session is hashed here; prompts, tool input,
 * responses, errors, emails, account and organization ids, terminals,
 * hosts and repositories are never read.
 */

export type UsageRow = {
  host: "claude-code" | "codex";
  signal: "metric" | "log";
  source:
    | "claude_code.cost.usage"
    | "claude_code.token.usage"
    | "claude_code.api_request"
    | "codex.sse_event";
  sessionRef: string;
  model: string | null;
  agentScope: AgentScope | null;
  agentName: string | null;
  tokenType: TokenType | null;
  /** A whole count, as text. */
  tokens: string | null;
  /** USD as a decimal, as text. */
  costUsd: string | null;
  /**
   * Whether the telemetry said the cost, or Nodrail estimated it; on a
   * token count, `unpriced` when its request got neither.
   */
  costSource: CostSource;
  temporality: "delta" | "cumulative" | "event";
  windowStart: Date;
  windowEnd: Date;
  pointKey: string;
};

/**
 * One resource's kept rows; how many points or records they came from; and
 * how many matched but couldn't be read.
 */
export type Allowed = {
  resource: Record<string, string>;
  rows: UsageRow[];
  kept: number;
  rejected: number;
};

const COST = "claude_code.cost.usage";
const TOKENS = "claude_code.token.usage";
const API_REQUEST = "claude_code.api_request";
const CODEX_EVENT = "codex.sse_event";

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

const nanos = /^\d{1,20}$/;
/** Nanoseconds as a time, or null when unset or not a time. */
function timeOf(value: string): Date | null {
  if (!nanos.test(value) || value === "0") return null;
  const at = new Date(Number(BigInt(value) / 1_000_000n));
  return Number.isNaN(at.getTime()) ? null : at;
}

const session = (id: string | undefined) =>
  id && id.length <= MAX_SESSION_ID_LENGTH ? sessionRef(id) : null;

/** The model, unset, or invalid (undefined). */
function modelOf(value: string | undefined): string | null | undefined {
  if (value === undefined || value === "") return null;
  return MODEL_PATTERN.test(value) ? value : undefined;
}

/** A subagent type as a lowercased name; anything else is left out. */
function agentNameOf(value: string | undefined) {
  const name = value?.toLowerCase();
  return name && AGENT_NAME_PATTERN.test(name) ? name : null;
}

/** Metrics name the coarse category; a mod's own requests are auxiliary. */
function metricScope(value: string | undefined): AgentScope | null {
  if (value === undefined) return null;
  return value === "main" || value === "subagent" ? value : "auxiliary";
}

/** The main thread's event sources: interactive, and headless or Agent SDK. */
const MAIN_EVENT_SOURCES = new Set(["repl_main_thread", "main", "sdk"]);

/**
 * Events name the finer source: a subagent raised it when it has an
 * `agent_id`, or (in versions before `agent_id`) when its source is
 * `agent:<kind>`; the main thread's is `repl_main_thread` interactively,
 * `sdk` headless (`claude -p`, the Agent SDK, CI), or none; anything else,
 * such as `compact`, is auxiliary.
 */
function eventScope(attributes: Record<string, string>): AgentScope {
  if (attributes.agent_id) return "subagent";
  const source = attributes.query_source;
  if (source === undefined || MAIN_EVENT_SOURCES.has(source)) return "main";
  return source.startsWith("agent:") ? "subagent" : "auxiliary";
}

/** A count: a whole, non-negative number. */
function countOf(value: number | string | undefined): string | null {
  if (value === undefined) return null;
  const read = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(read) || read < 0) return null;
  const whole = Math.round(read);
  return Number.isSafeInteger(whole) ? String(whole) : null;
}

/** USD: a finite, non-negative decimal. */
function costOf(value: number | string | undefined): string | null {
  if (value === undefined || value === "") return null;
  const read = typeof value === "number" ? value : Number(value);
  return Number.isFinite(read) && read >= 0 ? String(read) : null;
}

const tokenType = (value: string | undefined): TokenType | null =>
  TOKEN_TYPES.find((type) => type === value) ?? null;

/** The kept attributes that name a series, sorted, with the service. */
function seriesOf(
  point: MetricPoint,
  service: string,
  kept: Record<string, string | undefined>,
) {
  const parts = Object.entries(kept)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, value]) => `${key}=${value}`);
  return [point.name, ...parts, `service.name=${service}`].join("\n");
}

/** A counter point's window, session and model, or null when unreadable. */
function metricBasics(point: MetricPoint) {
  const attributes = point.attributes;
  const ref = session(attributes["session.id"]);
  const model = modelOf(attributes.model);
  const end = timeOf(point.time);
  const counted =
    point.kind === "sum" &&
    point.temporality !== "unspecified" &&
    point.value !== null;
  if (!counted || !ref || model === undefined || !end) return null;
  // A cumulative total is kept by its series and start: without a start,
  // each export would look like a new series and its total be added again.
  const started = timeOf(point.start);
  if (point.temporality === "cumulative" && !started) return null;
  const start = started ?? end;
  if (start > end) return null;
  return {
    ref,
    model,
    start,
    end,
    temporality: point.temporality as "delta" | "cumulative",
    value: point.value!,
  };
}

/** The point's measure: a cost, or tokens of a type Nodrail knows. */
function metricMeasure(point: MetricPoint, value: number) {
  if (point.name === COST) {
    const cost = costOf(value);
    return cost === null ? null : { type: null, tokens: null, cost };
  }
  const type = tokenType(point.attributes.type);
  const tokens = countOf(value);
  return type === null || tokens === null ? null : { type, tokens, cost: null };
}

/**
 * A Claude Code counter point, or null when it matched but can't be kept:
 * not a delta or cumulative sum, a cumulative one without its start, no
 * value, no session, a bad model or type.
 */
function metricRow(point: MetricPoint, service: string): UsageRow | null {
  const basics = metricBasics(point);
  const measure = basics && metricMeasure(point, basics.value);
  if (!basics || !measure) return null;
  const attributes = point.attributes;
  const series = seriesOf(point, service, {
    model: attributes.model,
    type: measure.type ?? undefined,
    query_source: attributes.query_source,
    "agent.name": attributes["agent.name"],
    "session.id": attributes["session.id"],
  });
  // A delta without a start covers the moment it names.
  const startNs = timeOf(point.start) ? point.start : point.time;
  return {
    host: "claude-code",
    signal: "metric",
    source: point.name === COST ? COST : TOKENS,
    sessionRef: basics.ref,
    model: basics.model,
    agentScope: metricScope(attributes.query_source),
    agentName: agentNameOf(attributes["agent.name"]),
    tokenType: measure.type,
    tokens: measure.tokens,
    costUsd: measure.cost,
    costSource: "reported",
    temporality: basics.temporality,
    windowStart: basics.start,
    windowEnd: basics.end,
    pointKey:
      basics.temporality === "delta"
        ? sha256(`delta\n${series}\n${startNs}\n${point.time}`)
        : sha256(`cumulative\n${series}\n${startNs}`),
  };
}

/** Which kept event a log record is, if any. */
function eventOf(record: LogRecordPoint) {
  const name = record.eventName ?? record.body;
  const said = record.attributes["event.name"];
  if (name === API_REQUEST || said === "api_request") return API_REQUEST;
  if (
    (name === CODEX_EVENT || said === CODEX_EVENT) &&
    record.attributes["event.kind"] === "response.completed"
  )
    return CODEX_EVENT;
  return null;
}

type Measure = {
  type: TokenType | null;
  value: string | null;
  costSource?: CostSource;
};

/** An event's measures, or null when one it carries can't be read. */
function measuresOf(
  source: typeof API_REQUEST | typeof CODEX_EVENT,
  a: Record<string, string>,
): Measure[] | null {
  const counted = (field: string, type: TokenType): Measure | null =>
    a[field] === undefined ? null : { type, value: countOf(a[field]) };
  let measures: (Measure | null)[];
  if (source === API_REQUEST)
    measures = [
      a.cost_usd === undefined
        ? null
        : { type: null, value: costOf(a.cost_usd) },
      counted("input_tokens", "input"),
      counted("output_tokens", "output"),
      counted("cache_read_tokens", "cacheRead"),
      counted("cache_creation_tokens", "cacheCreation"),
    ];
  else {
    // Codex counts cached input and cache writes inside input_token_count
    // (the Responses API's input_tokens): the rest is plain input.
    const parts = [
      a.input_token_count,
      a.cached_token_count ?? "0",
      a.cache_write_token_count ?? "0",
    ].map(countOf);
    const [input, cached, written] = parts;
    const plain = parts.some((part) => part === null)
      ? null
      : Number(input) - Number(cached) - Number(written);
    measures = [
      a.input_token_count === undefined
        ? null
        : {
            type: "input",
            value: plain !== null && plain >= 0 ? String(plain) : null,
          },
      counted("cached_token_count", "cacheRead"),
      counted("cache_write_token_count", "cacheCreation"),
      counted("output_token_count", "output"),
    ];
  }
  const present = measures.filter((one): one is Measure => one !== null);
  if (present.length === 0 || present.some((one) => one.value === null))
    return null;
  return priced(a, present);
}

/**
 * An event's measures with its cost: the one it reports; else one
 * estimated from its tokens at the model's price for the tier it asked for
 * (`service_tier`, Codex's); else none, and its tokens are marked unpriced.
 */
function priced(a: Record<string, string>, measures: Measure[]): Measure[] {
  if (measures.some((one) => one.type === null)) return measures;
  const tokens = Object.fromEntries(
    measures.map((one) => [one.type, one.value!]),
  );
  const cost = estimateCost(a.model || null, tokens, a.service_tier);
  return cost === null
    ? measures.map((one) => ({ ...one, costSource: "unpriced" }))
    : [...measures, { type: null, value: cost, costSource: "estimated" }];
}

/** A kept event's rows, or null when it matched but can't be kept. */
function logRows(
  record: LogRecordPoint,
  source: typeof API_REQUEST | typeof CODEX_EVENT,
): UsageRow[] | null {
  const a = record.attributes;
  const codex = source === CODEX_EVENT;
  const ref = session(codex ? a["conversation.id"] : a["session.id"]);
  const model = modelOf(a.model);
  const atNs = timeOf(record.time) ? record.time : record.observed;
  const at = timeOf(atNs);
  const measures = measuresOf(source, a);
  if (!ref || model === undefined || !at || !measures) return null;
  // The request names the event. Codex's has none, so the time it is kept
  // at does (the observed time when it has no other), with its sequence
  // number in the conversation when it says one.
  const sequence = a["event.sequence"];
  const request =
    a.request_id ??
    `time:${atNs}${sequence === undefined ? "" : `\nsequence:${sequence}`}`;
  return measures.map(({ type, value, costSource = "reported" }) => ({
    host: codex ? "codex" : "claude-code",
    signal: "log",
    source,
    sessionRef: ref,
    model,
    agentScope: codex ? null : eventScope(a),
    agentName: codex ? null : agentNameOf(a["agent.name"]),
    tokenType: type,
    tokens: type === null ? null : value,
    costUsd: type === null ? value : null,
    costSource,
    temporality: "event",
    windowStart: at,
    windowEnd: at,
    pointKey: sha256(`event\n${source}\n${ref}\n${request}\n${type ?? "cost"}`),
  }));
}

/** The kept rows of a metrics export, by resource. */
export function allowedMetrics(exports: ReceivedMetrics[]): Allowed[] {
  return exports.map(({ resource, points }) => {
    const service = resource["service.name"] ?? "";
    const rows: UsageRow[] = [];
    let rejected = 0;
    for (const point of points) {
      if (point.name !== COST && point.name !== TOKENS) continue;
      const row = metricRow(point, service);
      if (row) rows.push(row);
      else rejected++;
    }
    return { resource, rows, kept: rows.length, rejected };
  });
}

/** The kept rows of a logs export, by resource. */
export function allowedLogs(exports: ReceivedLogs[]): Allowed[] {
  return exports.map(({ resource, records }) => {
    const rows: UsageRow[] = [];
    let kept = 0;
    let rejected = 0;
    for (const record of records) {
      const source = eventOf(record);
      if (!source) continue;
      const measured = logRows(record, source);
      if (measured) {
        rows.push(...measured);
        kept++;
      } else rejected++;
    }
    return { resource, rows, kept, rejected };
  });
}
