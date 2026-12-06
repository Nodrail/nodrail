---
"@nodrail/sdk": patch
"@nodrail/cli": patch
---

The package descriptions, keywords, READMEs and docs now start from what a team declares in `nodrail.yaml`: its own receipt shapes, keys, limits, gates, checks and saved queries, which Nodrail plans, applies and enforces. A new [recipes page](https://github.com/Nodrail/nodrail/blob/main/packages/cli/docs/recipes.md) shows common needs as configuration (runs grouped by a ticket, one session per ticket, a scorecard as a saved query, opt-in sharing of reasons and lessons, gates backed by evidence or by your own receipt fields, one dispatch per brief field, receipts from Codex subagents, and agents imported through links), and the tests lock and plan every example on it. No behaviour changes.
