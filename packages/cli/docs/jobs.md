# Jobs (preview)

A job is work your project declares to start on its own terms: what starts it, who does the work, with what brief, where it runs, and how long it may take. You declare jobs under `jobs:` in `nodrail.yaml`, lock them with the rest of the setup, and start one with `nodrail job run <name>`.

Nodrail doesn't schedule compute or manage machines. A job runs where you already run agents. In this release that is the machine you run the command on (`runs_on: local`), started by a person or a CI step (`manual`).

**What is coming.** `runs_on: github-actions` (a workflow `nodrail apply` writes), `runs_on: command` (your own launcher), and the `github:` and `schedule:` triggers are accepted and checked now, so you can declare them. `nodrail plan` notes each one as not run yet, and `nodrail job run` refuses a job that doesn't run locally. Job lifecycle is recorded in this machine's run ledger only; the control plane doesn't show it yet.

## Declare a job

```yaml fragment
keys:
  issue:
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

`nodrail policy lock` refuses a job with an unknown field, a template that isn't one, an agent or team that isn't declared, a host the project doesn't set up, or a field that names no declared key. Every message names the job.

### Who the session is

`nodrail job run` starts the host as `nodrail apply` set it up, so the session is the started team's entry, and the policy hook judges it as that agent. A job therefore names either the team the project starts (`team:`) or that team's entry (`agent:`). Another agent is refused at lock time, with the fix.

## The brief

The template is filled by plain substitution, in one pass:

- `{{ event.<path> }}` reads the event file given with `--event`, by dot-separated field names and list positions (`{{ event.labels.0.name }}`).
- `{{ job.name }}` and `{{ job.trigger }}` (`manual` here) are the job's own.
- Nothing else: no expressions, filters, defaults or code. A placeholder that isn't a path is refused at lock time.
- A path that leads nowhere, or to an object, a list or null, stops the run before anything starts, with the path named. It never becomes an empty string.
- Values are untrusted text. What a value holds is never read as a placeholder, so `{{` in an issue title stays text. Control characters are removed (tabs and line breaks stay), each value is cut at 20,000 characters with a note saying how much was cut, and a brief over 100,000 characters is refused.
- The event file is a JSON object of at most 1 MiB.

## Keys and run limits

Each entry under `brief.fields` gives the [declared key](cli.md#recipe-group-work-by-issue-key) of the same name its value. The key must read an `env:` source: `nodrail job run` sets that variable for the host, so the hook pins the value and the key's [run limits](../../sdk/docs/rules.md#run-limits-and-path-locks) apply. A value must be a valid key value matching the key's `pattern`, or the run doesn't start.

The run is named `job:<name>:<values>`, the field values in order (`job:fix-issue:ENG-123`), so runs of one job on one issue share a history. A job without fields gets a fresh id each time (`job:tidy:3f0c…`), never a timestamp. `nodrail job run` sets `NODRAIL_RUN` to it.

Before each attempt, `nodrail job run` reads this clone's run limit leases. When a limit that counts sessions per one of the job's keys is full, held by sessions other than this command's own attempts, the job is `refused`: the host never starts, and the command names the run holding the key. Two starts at the same moment can both pass this check; the hook still counts every call, so the later session is held to the limit. In a project connected with `decide: cloud`, the control plane counts the limits and the hook asks it; the local check is skipped.

## Run a job

```sh
nodrail job run fix-issue --event issue.json
nodrail job run fix-issue --event issue.json --dry-run
```

A person or a CI step runs it, never an agent: the setup guard refuses every `nodrail` command to agents. It runs in the project folder, from the locked setup only, and only once the host enforces the locked policy there, read the same way as `nodrail plan --require-active`. It refuses otherwise, and nothing starts.

It starts the host headless, with the brief on stdin rather than in the command line, so no shell reads it and no length limit cuts it:

| Host          | Command line   |
| ------------- | -------------- |
| `claude-code` | `claude -p`    |
| `codex`       | `codex exec -` |

The host's output streams through; with `--json` it goes to stderr and stdout gets the result. `--dry-run` prints the brief, the run, the environment it sets and the command line, and starts nothing. It reads only files and doesn't check the hook.

Each attempt ends in one outcome:

| Outcome     | When                                                                                                      | Exit code |
| ----------- | --------------------------------------------------------------------------------------------------------- | --------- |
| `succeeded` | The host exited 0                                                                                         | 0         |
| `failed`    | The host exited with another code, or couldn't start                                                      | 1         |
| `stopped`   | The run was stopped (`nodrail stop`, a loop guard) before or while it ran, or the command was interrupted | 1         |
| `refused`   | A run limit on the job's key was full, so the host never started                                          | 2         |
| `timed_out` | It ran past `timeout_minutes`; the host and every process it started were ended                           | 124       |

A `retry` starts another attempt after an outcome it lists, up to `max` times; the command exits with the last attempt's outcome. A stopped or refused run is never retried.

## What is recorded

Each attempt adds two events to the run in this machine's ledger: `run.started` (`job`, `trigger`, `attempt`) when the host starts, and `run.finished` (`job`, `attempt`, `outcome`, `exit_code`) when it ends. A refused or stopped attempt that never started records `run.finished` alone. The steps, calls and receipts of the session are recorded by the hook as in any run.

- `nodrail-policy runs` lists each run with its job and latest outcome, and `nodrail-policy runs show <run>` shows each attempt.
- `nodrail runs query --list <n>` shows the job and outcome next to each listed step.
