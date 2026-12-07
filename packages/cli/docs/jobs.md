# Jobs (preview)

A job is work your project declares to start on its own terms: what starts it, who does the work, with what brief, where it runs, and how long it may take. You declare jobs under `jobs:` in `nodrail.yaml`, lock them with the rest of the setup, and start one with `nodrail job run <name>`.

Nodrail doesn't schedule compute or manage machines. A job runs where you already run agents. In this release that is the machine you run the command on (`runs_on: local`), started by a person or a CI step (`manual`).

**What is coming.** `runs_on: github-actions` (a workflow `nodrail apply` writes), `runs_on: command` (your own launcher), and the `github:` and `schedule:` triggers are accepted and checked now, so you can declare them. `nodrail plan` notes each one as not run yet, and `nodrail job run` refuses a job that doesn't run locally. Job lifecycle is recorded in this machine's run ledger only; the control plane doesn't show it yet.

## Declare a job

A job's session starts as the project's Team's `entry:` agent (see [who the session is](#who-the-session-is)), so a Claude Code project with jobs declares a Team with an `entry:`, and the job names that team or its entry. In `nodrail.yaml`, the key and the job:

```yaml fragment
keys:
  issue:
    # env: first: the value the job sets wins over the branch's.
    from: [env:NODRAIL_ISSUE, "branch:([A-Z][A-Z0-9]+-\\d+)"]

jobs:
  fix-issue:
    on:
      - manual: {}
      - github: { issues: [labeled] } # not run yet: needs runs_on: github-actions
    runs_on: local
    agent: lead
    host: claude-code
    brief:
      template: |
        Fix {{ event.issue.key }}: {{ event.issue.title }}

        {{ event.issue.body }}
      fields: { issue: "{{ event.issue.key }}" }
    secrets: [ANTHROPIC_API_KEY]
    timeout_minutes: 60
    retry: { max: 1, on: [failed, timed_out] }
```

And in the folder `resources:` names, the agent and the Team that starts as it:

```yaml
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: lead }
spec: { instructions: ./lead.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Team
metadata: { name: fixers }
spec: { entry: lead, members: [lead] }
```

| Field             | What it says                                                                                                                                                                                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `on`              | What starts it, one per entry: `manual: {}` (a person or CI runs `nodrail job run`), `github: { <event>: [<activity types>] }` for `issues`, `issue_comment`, `pull_request`, `pull_request_review` and `workflow_run`, or `schedule: { cron: "0 6 * * 1" }` |
| `runs_on`         | `local`, `github-actions` or `command`. Only `local` runs in this release                                                                                                                                                                                    |
| `agent` or `team` | Who does the work, one of the two. See [who the session is](#who-the-session-is)                                                                                                                                                                             |
| `host`            | `claude-code` or `codex`, one of the project's `runtimes`                                                                                                                                                                                                    |
| `brief.template`  | The prompt the host gets, with `{{ path }}` placeholders. See [the brief](#the-brief)                                                                                                                                                                        |
| `brief.fields`    | Values for declared keys, each a template, by the key's name. See [keys and run limits](#keys-and-run-limits)                                                                                                                                                |
| `secrets`         | Environment variables the job needs, by name only. `nodrail job run` refuses to start when one isn't set. Values never go in `nodrail.yaml`, and `--dry-run` shows names only                                                                                |
| `timeout_minutes` | 1 to 1440, 60 by default. At the timeout the host and every process it started are ended                                                                                                                                                                     |
| `retry`           | `max` (0 to 3) more attempts, `on` the outcomes that start one: `failed`, `timed_out`                                                                                                                                                                        |

`nodrail policy lock` refuses a job with an unknown field, a template that isn't one, an agent or team that isn't declared, a host the project doesn't set up, or a field that names no declared key, or a key whose first source isn't `env:`. The keys are the ones the compiled policy declares, the same set the hook reads. Every message names the job and the fix.

### Who the session is

`nodrail job run` starts the host as `nodrail apply` set it up, so the session is the started team's entry, and the policy hook judges it as that agent. A job therefore names either the team the project starts (`team:`) or that team's entry (`agent:`). Another agent, or any agent in a project that starts no team, is refused at lock time, with the fix.

## The brief

The template is filled by plain substitution, in one pass:

- `{{ event.<path> }}` reads the event file given with `--event`, by dot-separated field names and list positions (`{{ event.labels.0.name }}`).
- `{{ job.name }}` and `{{ job.trigger }}` (`manual` here) are the job's own.
- Nothing else: no expressions, filters, defaults or code. A placeholder that isn't a path is refused at lock time.
- A path that leads nowhere, or to an object, a list or null, stops the run before anything starts, with the path named. It never becomes an empty string.
- Values are untrusted text. What a value holds is never read as a placeholder, so `{{` in an issue title stays text. Control characters, the byte order mark, bidirectional overrides and isolates (U+202A to U+202E, U+2066 to U+2069) and tag characters (U+E0000 to U+E007F) are removed; tabs and line breaks stay. Each value is cut at 20,000 characters, never inside a character, with a note saying how much was cut, and a brief over 100,000 characters is refused.
- The event file is a JSON object of at most 1 MiB.

## Keys and run limits

Each entry under `brief.fields` gives the [declared key](cli.md#recipe-group-work-by-issue-key) of the same name its value. The key's first source must be `env:`: `nodrail job run` sets that variable for the host, and the first source wins over any later one (a branch, a brief), so the hook pins the job's value and the key's [run limits](../../sdk/docs/rules.md#run-limits-and-path-locks) apply. `nodrail policy lock` refuses a key that reads another source first and says which to move. A value must be a valid key value matching the key's `pattern`, and can't hold `:`, or the run doesn't start.

The run is named `job:<name>:<values>`, the field values in order joined by `:` (`job:fix-issue:ENG-123`), so runs of one job on one issue share a history. A job without fields gets a fresh id each time (`job:tidy:3f0c…`), never a timestamp. `nodrail job run` sets `NODRAIL_RUN` to it and pins the key values in the run before the host starts, so the run shows `issue ENG-123` even when the agent makes no call.

Before each attempt, `nodrail job run` reads this clone's run limit leases with the same count the hook's admission makes. When a limit that counts sessions or runs per one of the job's keys is full, the job is `refused`: the host never starts, and the command says which run holds the key, as the hook would. Two starts at the same moment can both pass this check; the hook still counts every call, and refuses the later session's calls. When the hook refuses a job's call for a full run limit, it records `run.limited` in the run, and the attempt ends `refused` whatever the host's exit code. In a project connected with `decide: cloud`, the control plane counts the limits and the hook asks it; the local check is skipped, and the hook's refusal still ends the attempt `refused`.

Before a retry, `nodrail job run` gives back the leases of the sessions the ended attempt started (on its run, between its start and its end), so the retry isn't refused on its own account while a dead session's lease runs out.

## Run a job

```sh
nodrail job run fix-issue --event issue.json
nodrail job run fix-issue --event issue.json --dry-run
```

A person or a CI step runs it, never an agent: the setup guard refuses every `nodrail` command to agents. It runs in the project folder, from the locked setup only, and only once the host enforces the locked policy there, read the same way as `nodrail plan --require-active`. It refuses otherwise, and nothing starts.

It starts the host headless, with the brief on stdin rather than in the command line, so no shell reads it and no length limit cuts it. Nobody is there to answer a permission prompt, so the host is started so that nothing prompts and Nodrail's hook is the authority on every call. These are flags on this launch only: no settings file is written.

| Host          | Command line                                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------------- |
| `claude-code` | `claude -p --permission-mode dontAsk`                                                                               |
| `codex`       | `codex exec --sandbox workspace-write --config approval_policy="never" -` (`read-only` when Codex's config sets it) |

- **Claude Code** runs in `dontAsk` mode, which refuses any call that isn't approved and never prompts. The hook approves each call the policy allows, but only in a job's session (see below). A call the policy denies is refused. So is a call that also reads a file no rule covers, and a call no rule covers, even with `unmatched: allow`, which in an interactive session leaves it to Claude Code's prompt. `bypassPermissions` is never used. In every other session the hook stays silent on an allowed call, as before, and Claude Code's own permissions still apply.
- **What Claude Code still decides.** Two of the person's own settings still apply, checked with Claude Code 2.1.339. Their `permissions.deny` wins over the hook's `allow`: a denied tool or command stays refused. And when the hook gives no answer for a call, `dontAsk` still runs what the person's settings pre-approve in `permissions.allow` (user settings or `--settings`). That happens with `unmatched: allow` and no rule covering the call, or when the hook fails without blocking or times out. In the same check, a project's `.claude/settings.json` allow list didn't pre-approve a call. With the default `unmatched: deny` and a hook that runs, nothing the policy doesn't allow goes ahead. In a job, a shell command that reads a file is refused when no rule covers the command itself, even if a file rule allows reading that file (`cat src/x` with no rule for it): allow the command explicitly. A call whose run is busy for more than 5 seconds (another hook holds its lock) fails closed: it is denied.
- **Codex** runs in its `workspace-write` sandbox with approvals `never`. The hook denies what the policy doesn't allow, and the sandbox lets commands write in the repository (and temporary folders) and nowhere else. What it refuses fails back to the agent instead of waiting for a person. A job never loosens Codex's own sandbox: when `sandbox_mode = "read-only"` is set at the top of `$CODEX_HOME/config.toml` (else `~/.codex/config.toml`) or of the project's `.codex/config.toml`, it runs `--sandbox read-only`. Profiles aren't read. Codex has no hook `allow` to give, so a job's session changes nothing in its hook's answers.

**How the hook knows a job's session, and why an agent can't fake one.** `nodrail job run` sets `NODRAIL_JOB=<name>`, `NODRAIL_RUN=job:<name>:…` and a random `NODRAIL_JOB_TOKEN`, new for each invocation, in the session's environment. It records the token's SHA-256 digest in the attempt's `run.started`. The hook treats the session as the job's only when the run's ledger has an attempt of that job, with that token's digest, that hasn't finished. So:

- The environment alone proves nothing. `NODRAIL_JOB=fix NODRAIL_RUN=job:fix:X claude -p …`, run by anyone, gets no `allow` unless it also carries the token of an attempt still running.
- A finished attempt's token proves nothing either.
- The ledger is one of the setup's files, which the policy keeps from every agent, and an agent can't run `nodrail`. It can't write a `run.started` of its own.
- A command an agent runs is a child of its session. Setting a variable there can't reach that session or its hook.

The token is in the environment of the job's own processes, so what runs inside a job's attempt can pass it on, for example to a nested `claude -p`. That nested session is held to the same policy, in the same run, for as long as the attempt runs. Another process that can read the job's environment while it runs (same user) could do the same, so don't run jobs where an agent can read other processes' environments. The marker lifts nothing the policy denies. It only turns the policy's own allow into Claude Code's allow, in a session that would otherwise refuse the call.

The hook the host runs must be this nodrail's: `nodrail job run` refuses to start when `nodrail apply` would still change any file, so an installed nodrail's hook is the very same build. A hook too old to know jobs fails closed. The 0.14.0 hook throws on a run with `run.started` in it and blocks every call, and without its `allow` Claude Code refuses them anyway.

The host's output streams through; with `--json` it goes to stderr and stdout gets the result. `--dry-run` prints the brief, the run, the environment it sets and the command line, and starts nothing. It reads only files and doesn't check the hook.

Each attempt ends in one outcome:

| Outcome       | When                                                                                                                                                                                         | Exit code |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| `succeeded`   | The host exited 0                                                                                                                                                                            | 0         |
| `failed`      | The host exited with another code                                                                                                                                                            | 1         |
| `stopped`     | The run was stopped (`nodrail stop`, a loop guard) before or while it ran, or the command was interrupted                                                                                    | 1         |
| `refused`     | A run limit on the job's key was full: before the host started, or for a call while it ran                                                                                                   | 3         |
| `not_started` | It couldn't start: the job isn't one the locked setup runs here, a secret isn't set, the host doesn't enforce the policy here, the host isn't on `PATH`, or the brief or event can't be read | 4         |
| `timed_out`   | It ran past `timeout_minutes`; the host and every process it started were ended                                                                                                              | 124       |

A `retry` starts another attempt after an outcome it lists, up to `max` times; the command exits with the last attempt's outcome. A stopped, refused or not started run is never retried.

On an interrupt (Ctrl-C, `SIGTERM`, `SIGHUP`) the host's whole process tree gets `SIGTERM`, then `SIGKILL` 5 seconds later, or at once on a second interrupt. On Windows the tree is ended with `taskkill /T /F` from the system folder. If `nodrail job run` itself is killed with `SIGKILL`, it can end nothing: the host may keep running, its calls still judged by the hook, and its run limit lease held until it runs out. If whoever reads its output goes away (`nodrail job run … | head`), it keeps running and drops what it can't write, so the timeout still ends the host and the outcome is still recorded.

## What is recorded

Each attempt adds events to the run in this machine's ledger:

- `run.started` (`job`, `trigger`, `invocation`, `attempt`, the token's `token` digest, and its `deadline`, past which nothing runs it) when the host starts.
- `run.session` (`invocation`, `attempt`, `session`) for each session the hook finds carrying the attempt's token.
- `run.limited` (`limit`, `invocation`, `attempt`, `session`) when a run limit refuses one of its calls.
- `run.finished` (`job`, `invocation`, `attempt`, `outcome`, `exit_code`) when it ends.

`invocation` tells apart two `nodrail job run` commands on the same run. An attempt that never started (refused, stopped, not started) records `run.finished` alone. A brief or event that can't be read, or a job the locked setup doesn't run here, records nothing, as the run isn't named yet. The job's key values are pinned as `run.key` events before the host starts. The steps, calls and receipts of the session are recorded by the hook as in any run.

From this release on, a reader skips a ledger line whose event type it doesn't know (`run.` and a name) and reads the rest. Any other line it can't read still stops a decision. Older readers, the 0.14.0 hook and CLI included, don't skip: they fail on a run with job events in it. The listings (`nodrail-policy runs`, `nodrail runs query`) report a run file they can't read and list the others.

- `nodrail-policy runs` lists each run with its job and where it stands: its newest attempt, as it ended or still runs. Another invocation's refusal doesn't hide an attempt that runs. An attempt left without an end past its `deadline` (its runner was killed) shows `unknown`. `nodrail-policy runs show <run>` shows each attempt.
- `nodrail runs query --list <n>` shows, next to each listed step, the attempt it ran in and that attempt's outcome.
