---
"@nodrail/sdk": patch
"@nodrail/cli": patch
---

The local scorecard grouped by a field answers as Cloud does: `by: "field"`, the `field`, and `field_coverage` with how many finished executions had a value. Agents and executions are counted from finished steps only in every view, so an agent that only made calls no longer counts as an executing agent. The preset views answer `field: null` and `field_coverage: null`. The docs now say that scorecard attribution comes from receipts the agents report about their own work.
