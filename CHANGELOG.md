# Changelog

## Unreleased

- Export token counts per Claude Code session and subagent with `projection.usage: true`, and total them by model and stage with the `nodrail.usage.tokens` counter. With this option on, Nodrail reads token counts from the local transcript, which it otherwise never opens. A compaction makes the usage of that work `partial`, or `unavailable` if it did nothing else, because the transcript leaves out its tokens. Work resumed later is not affected. Requests that the transcript does not record at all are not counted.
- The option is off by default. Existing recipes export the same fields. Older recorders reject it.

## v0.2.0-preview.4

- The recorder and plugins are now 0.2.0. The Python SDK is now 0.5.2.
- Export why a Claude Code tool call failed with `projection.failures: true`: an error type, the exit code and a listed program name. Count failures by type with the `@tool_failure` measure source.
- Export the host's session and tool-call IDs with `projection.native_ids: true` to join Nodrail events with the host's own telemetry.
- Both options are off by default. Existing recipes export the same fields. Install this version before adding the options, because older recorders reject them.
- Python SDK: wait up to 5 seconds for the durable outbox lock instead of losing the span.

## v0.1.2-preview.3

- The recorder and plugins are now 0.1.2. The Python SDK stays at 0.5.1.
- Link a Claude Code or Codex session to the process that launched it when `NODRAIL_TRACEPARENT` carries a valid trace context. Sessions without one still start their own trace.

## v0.1.1-preview.2

- Update the recorder's OpenTelemetry, gRPC and protobuf dependencies. The recorder and plugins are now 0.1.1.
- Link the Python 0.5.1 distribution to verified downloads. SDK runtime behavior is unchanged.
- Verify Python build tools and dependencies by hash and build the wheel and source distribution without resolving new packages.
- Publish with immutable assets and a protected tag. The original preview remains available.

## v0.1.0-preview.1

First public observability preview. Includes the 0.1.0 recorder and native plugins plus the 0.5.0 Python SDK.

- Trace single-agent work and delegated stages using Claude Code, Codex, Python or script events.
- Define fields, receipts, evidence, durations and counters in YAML and export OTLP/HTTP to your receiver.
- Recover admitted native observations through an encrypted local inbox and inspect outstanding work with `nodrail status`.
- Test with the included synthetic workflows before instrumenting a live project.

**Known limits.** Native coverage follows the events emitted by each host. Queues have finite capacity and retention. A lost receiver acknowledgement can lead to redelivery. A reported receipt alone cannot establish that an independent check passed.

The previous policy and workspace tooling remains in [nodrail-legacy](https://github.com/Nodrail/nodrail-legacy). Keep those configurations separate.
