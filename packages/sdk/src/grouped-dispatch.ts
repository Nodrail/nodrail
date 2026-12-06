// Local counter for synchronous Claude Code Agent calls. It does not claim
// to count the child session's lifetime; Cloud admission remains unsupported.
import { describeToolCall, nonEmptyText, type ToolInput } from "./actions.ts";
import { runLimitReason, type RunLimit } from "./coordination-rules.ts";
import { claimDispatch, DISPATCH_EXPIRY_SECONDS } from "./dispatch-leases.ts";
import type { RunLimitAnswer } from "./hook-run-limit.ts";
import { hasContracts, type PolicyDocument } from "./policies.ts";
import type { ActionDescriptor } from "./protocol.ts";
import { git, nodrailDirectory, type Environment } from "./run-key.ts";
import { briefValueAt, groupFieldIn } from "./brief-group-field.ts";
import { readBrief, type BriefContract } from "./shapes/brief.ts";

const said = (limit: RunLimit, reason: string): RunLimitAnswer =>
  limit.mode === "warn"
    ? {
        warning: `Nodrail: warning: ${reason} This call goes ahead: the limit only warns.`,
      }
    : {
        refusal: `Nodrail: ${reason}`,
        denial: {
          kind: "run_limit",
          id: limit.id,
          active: 0,
          max: limit.max,
        },
      };

/**
 * A dispatch's group value; `undeclared` when its brief has no such field,
 * or, under `missing: skip`, declares it as one that can't be counted.
 */
function scalarGroupField(
  contract: BriefContract,
  brief: Record<string, unknown>,
  { brief: field, missing }: { brief: string; missing: "deny" | "skip" },
):
  | { value: string | number | boolean }
  | { missing: true }
  | { undeclared: true }
  | null {
  const declared = groupFieldIn(contract, field);
  if (
    declared === "undeclared" ||
    (declared === "unreportable" && missing === "skip")
  )
    return { undeclared: true };
  if (declared !== "scalar") return null;
  const value = briefValueAt(brief, field.split("."));
  if (value === undefined) return { missing: true };
  if (
    typeof value !== "string" &&
    typeof value !== "number" &&
    typeof value !== "boolean"
  )
    return null;
  return { value };
}

/** Every host's tool that starts a subagent: Claude Code's, Copilot's and Codex's. */
const DISPATCH_TOOLS = new Set([
  "Agent",
  "Task",
  "spawn_agent",
  "collaborationspawn_agent",
]);

/** Whether a tool call starts a subagent, on any host. */
export const isDispatchCall = (event: Record<string, unknown>) =>
  DISPATCH_TOOLS.has(nonEmptyText(event.tool_name) ?? "");

function targetOf(event: Record<string, unknown>) {
  const tool = nonEmptyText(event.tool_name);
  if (tool !== "Agent" && tool !== "Task") return null;
  const input = event.tool_input;
  if (typeof input !== "object" || input === null || Array.isArray(input))
    return { refusal: "the Agent call input is unavailable" } as const;
  const args = input as ToolInput;
  if (args.run_in_background === true)
    return {
      refusal: "background Agent calls have no synchronous completion boundary",
    } as const;
  const action = describeToolCall(tool, args, nonEmptyText(event.cwd));
  if (
    !action ||
    action.operation !== "agent" ||
    action.resource.kind !== "agent"
  )
    return { refusal: "the target Agent could not be identified" } as const;
  return { action, args } as const;
}

function valueForGroup(
  document: PolicyDocument,
  limit: RunLimit,
  target: { action: ActionDescriptor; args: ToolInput },
):
  | { value: string | number | boolean }
  | { answer: RunLimitAnswer }
  | { skipped: true } {
  const selector = limit.group_by!;
  const contract = hasContracts(document)
    ? document.briefs?.[target.action.resource.id]
    : undefined;
  if (!contract)
    return selector.missing === "skip"
      ? { skipped: true as const }
      : {
          answer: said(
            limit,
            `run limit ${limit.id} requires brief field ${selector.brief}, but ${target.action.resource.id} has no declared brief`,
          ),
        };
  const reading = readBrief(
    typeof target.args.prompt === "string" ? target.args.prompt : null,
    contract,
    target.action.resource.id,
  );
  if (reading.state === "missing" && selector.missing === "skip")
    return { skipped: true as const };
  if (reading.state !== "valid")
    return {
      answer: said(
        limit,
        `run limit ${limit.id} needs a valid ${selector.brief} field in ${target.action.resource.id}'s brief; dispatch denied (${reading.reason})`,
      ),
    };
  const field = scalarGroupField(contract, reading.value, selector);
  if (!field)
    return {
      answer: said(
        limit,
        `run limit ${limit.id} can group only by a reported, unclassified scalar brief field; ${selector.brief} is unavailable`,
      ),
    };
  if ("missing" in field || "undeclared" in field)
    return selector.missing === "skip"
      ? { skipped: true }
      : {
          answer: said(
            limit,
            "undeclared" in field
              ? `run limit ${limit.id} requires brief field ${selector.brief}, which ${target.action.resource.id}'s brief doesn't declare`
              : `run limit ${limit.id} requires brief field ${selector.brief}, which is missing from this dispatch`,
          ),
        };
  return field;
}

function claimGroup(
  event: Record<string, unknown>,
  limit: RunLimit,
  value: string | number | boolean,
  place: { env: Environment; now: Date; attemptId: string },
): RunLimitAnswer {
  const selector = limit.group_by!;
  const sessionId = nonEmptyText(event.session_id);
  const callId = nonEmptyText(event.tool_use_id);
  if (!sessionId || !callId)
    return said(
      limit,
      `run limit ${limit.id} needs a stable parent session and tool call id`,
    );
  try {
    const cwd = nonEmptyText(event.cwd) ?? process.cwd();
    if (!git(cwd, ["rev-parse", "--git-common-dir"]))
      return said(
        limit,
        `run limit ${limit.id} needs a Git clone to establish project scope`,
      );
    const result = claimDispatch(nodrailDirectory(cwd, place.env), {
      limit: limit.id,
      field: selector.brief,
      value,
      callId,
      sessionId,
      max: limit.max,
      now: place.now,
      attemptId: place.attemptId,
    });
    if (result.admitted)
      return result.created ? { dispatchClaims: [place.attemptId] } : {};
    const seen = Date.parse(result.holder.seen_at ?? result.holder.started_at);
    const seconds = (ms: number) => Math.max(0, ms / 1000);
    const full = {
      id: limit.id,
      max: limit.max,
      active: result.active,
      across: limit.across,
      unit: "dispatches" as const,
      dispatch_holder: {
        session: result.holder.ref ?? null,
        idle_seconds: seconds(place.now.getTime() - seen),
        expires_in_seconds: seconds(
          seen + DISPATCH_EXPIRY_SECONDS * 1000 - place.now.getTime(),
        ),
        quiet: result.unknown,
      },
    };
    return limit.mode === "warn"
      ? { warning: runLimitReason({ ...full, mode: "warn" }) }
      : {
          refusal: runLimitReason(full),
          denial: {
            kind: "run_limit",
            id: limit.id,
            active: result.active,
            max: limit.max,
          },
        };
  } catch (error) {
    return said(
      limit,
      `run limit ${limit.id} cannot record this dispatch lease (${(error as Error).message})`,
    );
  }
}

/** Fail-closed local claim for a validated brief scalar, or no-op off Agent calls. */
export function groupedDispatchLimit(
  event: Record<string, unknown>,
  document: PolicyDocument,
  limit: RunLimit,
  place: { env: Environment; now: Date; attemptId: string; host?: string },
): RunLimitAnswer {
  if (!limit.group_by || !isDispatchCall(event)) return {};
  // Only a dispatch is counted: any other call of any host goes on.
  if (place.host && place.host !== "claude-code")
    return said(
      limit,
      `run limit ${limit.id} cannot enforce grouped dispatches on ${place.host}; use local Claude Code`,
    );
  const target = targetOf(event);
  if (!target) return {};
  if ("refusal" in target)
    return said(
      limit,
      `run limit ${limit.id} cannot count this grouped dispatch: ${target.refusal}`,
    );
  if (limit.across !== "project")
    return said(
      limit,
      `run limit ${limit.id} cannot count environment-wide dispatches without Cloud`,
    );

  const group = valueForGroup(document, limit, target);
  if ("answer" in group) return group.answer;
  if ("skipped" in group) return {};
  return claimGroup(event, limit, group.value, place);
}
