---
"@nodrail/sdk": minor
---

The forms released with `@nodrail/sdk` 0.12.0 now run on the general engine, as shortcuts for it, and decide exactly as before:

- **Gates.** A requirement is evaluated as `where` conditions on the step's record, the same record `nodrail runs query` and `query_steps` read, on the machine and in Cloud. `verdict:` is the shortcut for the condition on the verdict role's word; a declared receipt's `where` paths are read under `value`. `requirementWhere` from `@nodrail/sdk` gives a requirement's conditions. `verdict:` is now optional: with a declared receipt, a requirement can decide on `where` alone, as in `{ agent: builder, where: { status: done } }`, and it still needs the agent's latest valid receipt under the pinned contract. A receipt shape no longer needs a verdict role. A requirement without `verdict` compiles to `verdicts: []` with its agent's contract; one with `verdict` compiles to the same bytes as before.
- **Roles.** `verdict`, `findings` and `usage` are read at the declared path their role is on, through one reader, `roleValue` from `@nodrail/sdk/contracts`, on the machine and in Cloud.
- **The receipt with no contract.** It is read with the default shape, shipped as data: `DEFAULT_RECEIPT` from `@nodrail/sdk/receipts` declares `verdict`, `findings`, `tokens` and `usd` and their roles. `parseReceipt` and the Cloud hook's fallback reader both read it. The same block gives the same reading, and nothing new leaves the machine. `fixedReading` reads a message with it and gives an empty reading when there is no receipt.
- **Budgets.** `tokens` and `usd` on an agent-reported budget sum `usage.tokens` and `usage.usd` on the steps' records, the paths the step query sums. Cloud reads a numeric budget's `sum` path with the SDK's path reader.

A conformance test pins this. Every rule file, contracts fixture and `nodrail.yaml` in the docs, catalog, examples and fixtures, and those 0.12.0 shipped, must compile to the same documents and digests, and decide the same on sample steps, receipts and runs.

Nothing is removed or renamed, so nothing needs migrating. Files that compiled before compile to the same documents; only a receipt without a verdict role, or a requirement without `verdict`, both refused before, now compile.
