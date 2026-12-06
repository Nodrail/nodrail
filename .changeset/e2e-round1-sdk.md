---
"@nodrail/sdk": minor
---

Fixes from a self-hosted end-to-end run:

- A key pinned from the environment that changes within the run is now recorded as ignored (`run.key` with `ignored: true`, shown by `nodrail-policy runs show`) and the hook warns once, as documented. The hook reads the environment sources from the pin's rank on as well; the branch is still not read again, so switching branch stays quiet.
- A run limit that counts dispatches only warns on a host that can't count them (Codex reports no dispatch's end), whatever its `mode`. The same policy keeps denying on Claude Code, where a background Agent call, or any dispatch other than `Agent` or `Task`, is still refused.
- A connected hook whose Team has no `entry` asks the control plane as the session agent, as the local hook names it, so the Team's rules for the session apply there too.
- Redaction no longer hides the word after any "basic": a value after the `Basic` scheme, in any case, is hidden when it is base64 of text holding a colon, as `user:password` is. An `Authorization:` header still hides any scheme's value.
- `@nodrail/sdk/protocol` exports `REDACTED_RESOURCE`, the resource id a call is described with when its arguments aren't sent, and `@nodrail/sdk/shapes` exports `sharedText` and `textBudget`, the redaction and caps `cloudValue` applies to shared text.
- The session agent of a Team without `entry` (`SESSION_AGENT`) is `MAIN_AGENT`, the name runs give calls outside any step.
