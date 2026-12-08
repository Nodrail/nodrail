---
"@nodrail/sdk": minor
"@nodrail/cli": patch
---

Fixes from an end-to-end run of the jobs docs.

- **A chained command that names a job's listed Skill** is still refused, and the refusal now names that file and the lone command to run instead: `run \`git add .claude/skills/x/SKILL.md\` as a call of its own, not chained and not after cd` (`loneLiftedCommand`, which returns `{ command, file }`). It does so only when that command, run alone from the session's folder, is one the lift takes; otherwise the refusal is the usual one. The learnings curator's instructions in `docs/learnings.md` say to run each command on its own.
- **`nodrail plan` and `apply`** say when a file that already matches wasn't written by nodrail (`already there, not written by nodrail: destroy leaves it`), so a later `destroy` leaving it is no surprise. Nodrail still never takes ownership of a file it didn't write, including one an earlier `destroy` left as yours.
- **Schema errors name the rule and the fix:** "at most 20 items: list fewer" instead of "Too big: expected array to have <=20 items", `use one of "local", "cloud"` (`use "revision"` for a single value), a record key that isn't a valid name, the nearest branch of a union, and `unknown key "x": remove it, or check the spelling against the docs`, in `nodrail.yaml`, rules files and contracts alike. A webhook notification's `fields` with a key that isn't shared gives one error instead of two.
- **`@nodrail/sdk/budgets`:** where a numeric budget stands (`covers`, `explainLimit`, `limitState`, `dayWindow`, `isTimeZone`, `localDate`), with no file, git or process code, for a server to import instead of `@nodrail/sdk/ledger`. A new public subpath, hence the SDK's minor version.
- **Docs:** `jobs.md` headings for the two runners are "On GitHub Actions" and "On your own launcher", so links to them work on GitHub and on the site; `--dry-run` reads the control plane for Cloud inputs; job lines in a `decide: cloud` plan are under `--details`; which Claude Code version a workflow installs and which one the permission notes were checked with. `webhooks.md` documents the test route (`POST /api/v1/webhooks/{id}/test` with a `{}` body), what `WEBHOOKS_ALLOW_LOCALHOST` allows, and that retries wait for the scheduler. `learnings.md` says `first_pass` needs a gate on qa.
