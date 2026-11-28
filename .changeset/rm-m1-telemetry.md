---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

Native agent telemetry becomes measured cost. `nodrail apply` turns on Claude Code's own usage metrics and events for a connected project, or one that reports to a Nodrail, with a new `nodrail otel-headers` command as its `otelHeadersHelper`, so no credential is written to a file; prompt and tool content logging stays off, `plan` shows the change and `destroy` removes it. `telemetry.agent_usage: false` in nodrail.yaml turns it off, and `telemetry` no longer needs `traces`. The SDK adds `decodeMetrics()` and `decodeLogs()` for OTLP metric and log exports and `sessionRef()`; the connected hook's access check names its run and hashed session, and local run events carry `nodrail.session`, so a session's usage joins its run.
