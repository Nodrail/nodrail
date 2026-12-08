---
"@nodrail/sdk": patch
"@nodrail/cli": patch
---

**Security: the setup guard follows cd in a chain.** From a subfolder, `cd .. && rm nodrail.yaml`, `cd .. && rm agents/skills/qa/SKILL.md`, `git -C .. rm nodrail.yaml`, `git --work-tree=.. checkout -- nodrail.yaml` and `env -C .. rm nodrail.yaml` passed the setup guard, which read every word from the session's folder. The guard (and the guard on a connection's data) now reads each word from every folder the line can be in: the session's, and each `cd` target and folder option (`-C`, `-chdir`, `--chdir`, `--directory`, `--dir`, `--cwd`, `--prefix`, `--git-dir`, `--work-tree`), each from every folder before it, and, in a loop or function, again until no new folder comes. A move whose folder can't be known before the line runs is denied, and the hook says so: `cd` to a variable, `$(…)`, backticks, an escape, a wildcard or brace expansion, `-`, `~user` or an empty target, `pushd`, `popd`, `cd` on a line that sets `CDPATH`, `HOME`, `OLDPWD` or `PWD`, and a folder option with such a value. Update the hook on every machine that relies on the setup guard.
