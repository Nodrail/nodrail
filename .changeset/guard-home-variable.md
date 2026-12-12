---
"@nodrail/cli": patch
"@nodrail/sdk": patch
---

The setup guard refuses a shell command that names `~/.nodrail` through a variable or a joined path, such as `$HOME/.nodrail/…`, `"$(echo ~)/.nodrail/…"` or a script's `HOME + '/.nodrail/…'`. It refused only the forms with `~` or the whole path. The folder holds run limit leases, staged writes and, now, the settings files `destroy` puts back.
