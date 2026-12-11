---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

A gate can require a saved query of the runs' steps: "the reviewer said ship for this issue in the last 7 days", with no custom hook (engine level 10, preview).

- **`requires: [{ query: <name>, per: key.<name>, where: { count: { min: 1 } } }]`:** `query` names a query under `queries:` in nodrail.yaml; `per` binds one of its key filters to this run's value of the key; `where` sets the least each measure must reach (default: `count` at least 1). The query reads one row: no `group_by` or `list`, only `count` and `sum(<path>)`. Only a lower bound is accepted, so a run the ledger lost can only keep the gate shut. It reads receipts, so it is agent-reported.
- **The hook reads only what the window needs:** run files written inside the query's `since`, each read whole; a line it can't read in any of them leaves the gate shut. A deny names the query, the key and its value, what it counted against the minimum, and `nodrail runs query <name> --key <key>=<value>` to see the steps.
- **`plan` carries only the queries a gate names** to the hook, in a generated `queries` entry, so a project that saves queries only to read them keeps its engine level. The lock asks for engine level 10 once a gate reads one. `contracts explain <gate>` says what the query counts and its authority.
- **`policy test --cases`:** a case gives its run's `keys`, and `history` lists earlier runs, each with `keys`, `ago` and `run`.
- **A control plane decides such a gate only once it lists `gate.query`.** None does yet: `apply`, `rules push` and the MCP `publish_rules` tool refuse to publish one to it, and each machine's hook decides it from its own ledger.
