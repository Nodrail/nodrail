# Reporting a security issue

[Open a private security advisory](https://github.com/Nodrail/nodrail/security/advisories/new) or contact hello@nodrail.com privately with a synthetic reproduction, operating system and affected version. Remove credentials, customer data, state snapshots and live traces. Avoid posting private details in an issue.

## Vulnerability disclosure

Please include the impact, affected releases, minimal steps to reproduce and any mitigation you know. For the preview, fixes target the current main branch and the next release. Older preview builds have no separate patch series.

We aim to acknowledge a private vulnerability report within three working days. We will assess the impact, discuss a coordinated disclosure timeline with the reporter and share any available workaround. When a fix is available, we will identify affected versions, remediation steps and credit the reporter with their consent. Contact us privately if a deadline or active exploitation requires faster coordination.

## Trust boundaries

- Run trusted binaries, plugins and YAML. A recipe can select environment variables and application fields for export. Use scoped credentials. Review the expanded configuration before installing it on other machines.
- The integration observes reported events. It cannot isolate a process, guarantee host delivery or independently verify an agent's claims.
- The native inbox encrypts filtered observations with a key stored alongside them. The outbound queue, Python journal, configured fields and exported keys may contain sensitive data. Use a private local state directory outside the project. Anyone with access to the account can read this state.
- Error text and commands stay out of local state and exports. `projection.failures` exports a fixed error type, an exit code and a program name from a built-in list. `projection.native_ids` exports the session and tool-call IDs that the host uses in its own telemetry and transcripts.
- Nodrail opens a host transcript only when `projection.usage` is on. It then reads the Claude Code transcript named by the hook and keeps request times, model names and token counts. No other transcript content, nor the file's path, reaches local state or exports.
- Use HTTPS for a remote OTLP/HTTP receiver. Plain HTTP is restricted to literal loopback addresses. The bearer token is used only over HTTPS. Stop and drain producers before changing destinations.
- Test with synthetic inputs before enabling real telemetry. The [operator guide](docs/operator.md) covers queue limits, failure signals and recovery.
