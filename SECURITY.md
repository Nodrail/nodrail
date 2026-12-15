# Reporting a security issue

[Open a private security advisory](https://github.com/Nodrail/nodrail/security/advisories/new) or contact hello@nodrail.com privately with a synthetic reproduction, operating system and affected version. Remove credentials, customer data, state snapshots and live traces. Avoid posting private details in an issue.

## Trust boundaries

- Run trusted binaries, plugins and YAML. A recipe can select environment variables and application fields for export. Use scoped credentials. Review the expanded configuration before installing it on other machines.
- The integration observes reported events. It cannot isolate a process, guarantee host delivery or independently verify an agent's claims.
- The native inbox encrypts filtered observations with a key stored alongside them. The outbound queue, Python journal, configured fields and exported keys may contain sensitive data. Use a private local state directory outside the project. Anyone with access to the account can read this state.
- Use HTTPS for a remote OTLP/HTTP receiver. Plain HTTP is restricted to literal loopback addresses. The bearer token is used only over HTTPS. Stop and drain producers before changing destinations.
- Test with synthetic inputs before enabling real telemetry. The [operator guide](docs/operator.md) covers queue limits, failure signals and recovery.
