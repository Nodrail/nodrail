---
"@nodrail/sdk": patch
"@nodrail/cli": patch
---

On Windows, a local lock (enrollment, project writes, the secret store) no longer crashes with `EPERM`, `EACCES` or `EBUSY` when another nodrail is releasing or reclaiming it at the same moment. Windows keeps a file or folder that another process is deleting in place until its last handle closes. A lock that runs into one now waits for it, then reports that another nodrail is busy if it is still there. It never removes anything it couldn't read. One acquire, commit or release waits at most 1.5 seconds in all across the lock, its guard and their entries, and a lease heartbeat waits at most 50 ms. A process lock that can't be released in that time emits a warning that other nodrail processes will find it busy until this one exits. On other systems these errors, including `EBUSY` on a claim, are still reported as they are.
