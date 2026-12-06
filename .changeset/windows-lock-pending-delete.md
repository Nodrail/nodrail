---
"@nodrail/sdk": patch
"@nodrail/cli": patch
---

On Windows, a local lock (enrollment, project writes, the secret store) no longer crashes with `EPERM`, `EACCES` or `EBUSY` when another nodrail is releasing or reclaiming it at the same moment. Windows keeps a file or folder that another process is deleting in place until its last handle closes. A lock that runs into one now waits for it, for about a second at most, and reports that another nodrail is busy if it is still there. It never removes anything it couldn't read. On other systems these errors are still reported as they are.
