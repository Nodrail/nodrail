---
"@nodrail/cli": patch
"@nodrail/sdk": patch
---

Doc links work from the installed package: a link to a file the package doesn't ship (another package's docs, a test fixture) is made absolute, pinned to the release's tag, when it is packed, and the pack check fails on any relative link that leads nowhere. The CLI ships `examples/otel-collector/strip-identity.yaml`, an OpenTelemetry Collector config that strips the email and account ids from Claude Code's and Codex's telemetry before it leaves the machine; telemetry.md says that without it the email leaves. The docs list every hook event `apply` installs per host, a capability matrix per host, and how to turn on audit mode (`connect: { decide: local, enforce: watch }`) with no server.
