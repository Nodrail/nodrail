# OTLP fixtures

Metric and log exports as Claude Code and Codex send them, written from their documentation: metric, event and attribute names from https://code.claude.com/docs/en/monitoring-usage (`claude_code.cost.usage`, `claude_code.token.usage`, `claude_code.api_request`, the standard attributes, delta temporality by default), and Codex's `[otel]` events (`codex.sse_event` with `event.kind = response.completed` and its token counts, `codex.user_prompt`, `codex.tool_result`). They carry what Nodrail must drop too: prompts, tool input and output, emails and account ids.

Times start at 1795000000000000000 ns; the tests move them to now. The same JSON is sent as `application/json` and, encoded by `packages/sdk/tests/support/otlp-proto.ts`, as `application/x-protobuf`.
