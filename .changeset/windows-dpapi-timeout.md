---
"@nodrail/sdk": patch
---

On Windows, storing a credential no longer fails when PowerShell is slow to start: writing a DPAPI-protected secret now waits up to 30 seconds. Reading one, which happens inside the hook, keeps its 10-second limit so the hook still answers in time. A timeout now says it was too slow instead of blaming the account.
