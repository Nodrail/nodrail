# Changelog

## 0.16.1

- Ship the hook from `@nodrail/sdk` 0.16.1: jobs, webhooks and run lifecycle reporting (preview), agent revisions on each step, `op: matches` rules that judge any word of a command, and a security fix: the setup guard now follows `cd` in a chained command (`cd .. && rm nodrail.yaml` from a subfolder was let through).

## 0.14.0

- Ship the hook from `@nodrail/sdk` 0.14.0: Codex subagent receipts and usage cost estimates, declared receipt shapes and keys, issue-scoped run limits, checks the hook runs itself as evidence, and a `recorded: false` marker for calls with no rules decision.

## 0.10.0

- Ship the hook from `@nodrail/sdk` 0.10.0, which replaces `@nodrail/client`. Same hook, same behaviour.

## 0.9.2

- Rebuild both plugin hooks with the 0.9.2 client: local secret files are read through a checked file descriptor, receipt and Markdown parsing no longer backtrack, and telemetry writes its status atomically and refuses redirects.

## 0.9.1

- Rebuild both plugin hooks with the 0.9.1 client.
- Document the upgrade from the standalone plugin to a repository connection.
- Use the origin saved alongside a self-hosted credential for Codex and Claude Code.
