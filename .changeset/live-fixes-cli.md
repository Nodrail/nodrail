---
"@nodrail/cli": patch
---

Fixes from live agent sessions. The Inventory report counts unmanaged items under the control plane's keys (`mcp_server`), so a machine with an MCP server nodrail didn't set up is reported instead of refused, and `apply` says when the control plane refused the report (with its error code) instead of calling it unreachable. `nodrail otel-headers` sends usage from a git worktree or second checkout of a project that said yes to usage telemetry, by the project's id, unless that folder said no itself.
