---
"@nodrail/sdk": patch
---

`simulate` checks a policy's rules once per call instead of twice. The document's own version already checked them, so the call costs about a third less.
