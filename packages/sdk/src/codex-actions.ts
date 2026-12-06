// How Codex's own agent tools read as actions.
import { agentName } from "./names.ts";
import { fingerprint, type ActionDescriptor } from "./protocol.ts";
import { nonEmptyText } from "./text.ts";
import { CODEX_NAMESPACE } from "./codex-namespace.ts";

type ToolInput = Record<string, unknown>;

/**
 * Codex starting a subagent: `agent_type` names its definition, and Codex
 * starts its default agent without one. The message it hands over arrives
 * encrypted, so only its fingerprint is kept.
 */
function codexSubagentCall(input: ToolInput): ActionDescriptor {
  const name = agentName(nonEmptyText(input.agent_type) ?? "default");
  return {
    tool: "codex",
    operation: "agent",
    resource: { kind: "agent", id: name },
    params: { agent_type: name, input_sha256: fingerprint(input) },
  };
}

/** Codex's other calls on agents it started: wait, send input, close… */
function codexCollaborationCall(
  name: string,
  input: ToolInput,
): ActionDescriptor {
  return {
    tool: "codex",
    operation: name.replace(/^collaboration/, ""),
    resource: { kind: "tool", id: name },
    params: { input_sha256: fingerprint(input) },
  };
}

/** Codex's names for working with subagents, without the spawn. */
export const CODEX_COLLABORATION = [
  "wait_agent",
  "send_input",
  "send_message",
  "followup_task",
  "resume_agent",
  "interrupt_agent",
  "close_agent",
  "list_agents",
] as const;

type CodexDescribe = (input: ToolInput) => ActionDescriptor;

/** A Codex agent tool's name, in one of Codex's namespaces or none. */
const AGENT_TOOL = new RegExp(
  `^${CODEX_NAMESPACE}(spawn_agent|${CODEX_COLLABORATION.join("|")})$`,
);

/**
 * How a Codex agent tool reads, or undefined for any other tool, or on any
 * other host. Codex names an agent tool from a namespace with the
 * namespace in front (`collaborationsend_message`,
 * `multi_agent_v1send_input`); `spawn_agent` keeps its own name in the
 * default and V1 namespaces (core/src/tools/registry.rs). A connection's
 * tool (`mcp__…`) is never one.
 */
export function codexDescriber(
  name: string,
  host: string | undefined,
): CodexDescribe | undefined {
  if (host !== "codex" || name.startsWith("mcp__")) return undefined;
  const tool = AGENT_TOOL.exec(name)?.[1];
  if (tool === undefined) return undefined;
  return tool === "spawn_agent"
    ? codexSubagentCall
    : (input) => codexCollaborationCall(tool, input);
}
