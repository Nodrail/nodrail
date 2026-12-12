---
"@nodrail/sdk": patch
"@nodrail/cli": patch
---

On Windows, hooks running side by side no longer fail when one replaces a file another has open. The run limit store, the saved policy and its last check, saved evidence, stored credentials, the setup record and the telemetry status are tried again for a moment. A run limit store that can't be written still refuses the call, and no slot is lost or freed.
