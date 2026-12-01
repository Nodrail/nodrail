// How Codex's own agent tools read as actions.
import { agentName } from "./names.ts";
import { fingerprint, type ActionDescriptor } from "./protocol.ts";
import { nonEmptyText } from "./text.ts";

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

/**
 * The namespaces Codex puts in front of an agent tool's name: multi-agent
 * v2's and v1's (Codex 0.172.0), or none.
 */
const CODEX_AGENT_NAMESPACES = ["collaboration", "multi_agent_v1", ""];

/** Codex's tool names, with a namespace in front and without. */
export const codexDescribers: [string, CodexDescribe][] =
  CODEX_AGENT_NAMESPACES.flatMap((space): [string, CodexDescribe][] => [
    [`${space}spawn_agent`, codexSubagentCall],
    ...CODEX_COLLABORATION.map((name): [string, CodexDescribe] => [
      `${space}${name}`,
      (input) => codexCollaborationCall(name, input),
    ]),
  ]);
