---
"@nodrail/cli": patch
---

`query_steps` and `nodrail runs query` docs: `gate_fail_rate` leaves out a call refused before any rule reads it (a paused agent, a stopped run, a full run limit, a held path lock or a used-up telemetry budget), from the local ledger and from the control plane alike, since such a call never reached a gate.
