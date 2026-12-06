// Codex's agent tool namespaces, with nothing imported, so the hook setup
// (client/setup.ts) can name them too.

/**
 * The namespaces Codex puts in front of its agent tools' names, or none:
 * `multi_agent_v1` (and later versions) and `collaboration`, the default
 * Multi-Agent V2 namespace (Codex 0.174.0: MULTI_AGENT_V1_NAMESPACE in
 * core/src/tools/handlers/multi_agents_spec.rs,
 * DEFAULT_MULTI_AGENT_V2_TOOL_NAMESPACE in core/src/config/mod.rs; the hook
 * names a tool `<namespace><name>`, protocol/src/tool_name.rs). A custom
 * `features.multi_agent_v2.tool_namespace` isn't read as Codex's: its tools
 * are judged as any other tool, so a dynamic tool such as
 * `crm_send_message` is never taken for a handoff. Written without `\d`,
 * as Codex's hook matcher reads it too.
 */
export const CODEX_NAMESPACE = "(?:collaboration|multi_agent_v[0-9]+)?";
