# Codex hook payloads

What Codex CLI 0.172.0 sends its command hooks, used by `tests/codex-hook.test.ts`.

**Where they come from: source, not live.** None of these files was captured from a running Codex. Codex runs a project's hooks only after the person trusts the folder and each hook, and these tests may not record trust for anyone. The fields come from the `rust-v0.172.0` tag of [openai/codex](https://github.com/openai/codex/tree/rust-v0.172.0/codex-rs):

| File                                                  | Source                                                                                                                                                                            |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `subagent-start.json`                                 | `hooks/schema/generated/subagent-start.command.input.schema.json`; `agent_id` and `agent_type` from `subagent_hook_context` in `core/src/hook_runtime.rs`                         |
| `subagent-stop.json`, `subagent-stop-no-message.json` | `hooks/schema/generated/subagent-stop.command.input.schema.json`; `last_assistant_message` is required but nullable                                                               |
| `stop.json`                                           | `hooks/schema/generated/stop.command.input.schema.json` (the root session's own turn)                                                                                             |
| `spawn-agent-post-tool-use.json`                      | `hooks/schema/generated/post-tool-use.command.input.schema.json`; `tool_response` is `SpawnAgentResult` in `core/src/tools/handlers/multi_agents/spawn.rs`                        |
| `user-prompt-submit.json`                             | `hooks/schema/generated/user-prompt-submit.command.input.schema.json`; a child's turn carries `agent_id` and `agent_type` (`inspect_pending_input` in `core/src/hook_runtime.rs`) |
| `wait-agent-post-tool-use.json`                       | the same schema; `tool_response` is `WaitAgentResult` in `core/src/tools/handlers/multi_agents/wait.rs`                                                                           |

What the source shows:

- A child started with `spawn_agent` (`SessionSource::SubAgent(ThreadSpawn)`) runs `SubagentStart` when it starts and `SubagentStop` at the end of each of its turns. Internal subagents (reviews, memory) run neither.
- `agent_id` is the child's thread id, the same on its start, its stops, its tool calls and in `spawn_agent`'s result. `agent_type` is the `agent_type` it was spawned with, or `default`.
- `session_id` is the root thread's id, shared by the root and every child.
- The root's own turn ends with `Stop`, never `SubagentStop`.
- A turn that starts from input (`send_input`, or the spawn message) runs `UserPromptSubmit`, a child's with its `agent_id` and `agent_type`; a turn started by an inter-agent message runs no hook.
- `wait_agent` answers `{status: {<target>: {"completed": <final message>}}, timed_out}`, keyed by the target string the model passed, with no agent type. The hook doesn't read it.
- The ids, paths and messages here are made up.
