---
"@nodrail/cli": patch
---

Agent usage telemetry sends less about you. `nodrail apply` now also sets `OTEL_METRICS_INCLUDE_ACCOUNT_UUID`, `OTEL_METRICS_INCLUDE_VERSION`, `OTEL_METRICS_INCLUDE_ENTRYPOINT` and `OTEL_METRICS_INCLUDE_REPOSITORY` to `false` for Claude Code, so your account id and install details no longer leave the machine with its telemetry. `plan` reports a conflict when your settings, or `.claude/settings.local.json`, turn any of them back on. The telemetry page now says what Claude Code still sends that can't be turned off (such as `user.email`, `organization.id` and its other events) and that Nodrail discards it on arrival.
