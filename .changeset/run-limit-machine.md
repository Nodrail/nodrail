---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

A run limit can count across this machine (engine level 12): `across: machine` counts in every clone and worktree of the repository on it, whatever `count` says.

- **Kept at home:** `~/.nodrail/leases/<repository>/leases.json`, the repository named by a digest of its first root commit (before one, its origin, case ignored on GitHub, GitLab and Bitbucket; else its git folder), so no remote setting moves it, with the same lock and whole-file writes as a clone's store. The setup guard keeps agents' commands out of `~/.nodrail/leases`, and a store that can't be read refuses every call it counts.
- **One admission across stores:** a call refused by a limit across the machine gives back what it took in the clone, and the other way round, also when a store can't be read.
- **`nodrail stop`** gives back the stopped run's leases in the clone's store and the machine's.
- **`nodrail leases list --machine`** and **`nodrail leases release <session> --confirm-ended --machine`** read and free this machine's leases; `leases list` now says when a call holds a lease.
- **Connected projects can't use one yet:** `plan` refuses it with `decide: cloud`, and no control plane that doesn't list `limit.calls` is given it.
