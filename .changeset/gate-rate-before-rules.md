---
"@nodrail/sdk": patch
"@nodrail/cli": patch
---

`gate_fail_rate` counts the same calls from the local ledger and from the control plane: a call the hook refused before recording it (a paused agent, a stopped run, a full run limit, a held path lock, a used-up or unknown telemetry budget, an unnamed run, an unreachable control plane) is in no run's ledger, so neither counts it. A connected hook now marks such a call `recorded: false` when it reports it, only to a control plane that lists the `decision.recorded` feature (an older one gets the decision without it); the control plane reads that mark, or, from an older hook, the kind of refusal it names.
