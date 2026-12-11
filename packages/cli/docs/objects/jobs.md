# Job

A job is work your project starts on its own terms: what starts it (`on`), who works (an agent or the team), with what brief, where it runs (`runs_on`), and how long it may take. Nodrail schedules no compute: a job runs where you already run agents, through a runner that is only an adapter. `local` is this machine; `github-actions` is a workflow `apply` writes, with GitHub as the event engine; `command` is your own launcher, such as a Kubernetes Job. The headless host runs behind the same policy hook as an interactive session, and each attempt's outcome is recorded.

**Stability: preview.** It works and is tested, and may change in a minor release; the changelog says how. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** `nodrail.yaml`, under `jobs:`. At most 50.
- **Written to:** `.github/workflows/nodrail-job-<name>.yml` for each `github-actions` job (pinned actions, minimal permissions, one run per key at a time).
- **Started by:** `nodrail job run <name>`, by a person, a CI step or the generated workflow. Agents can't run it: the setup guard refuses every `nodrail` command to them.

## Minimal example

```yaml nodrail.yaml
kind: nodrail.project/v1
runtime: claude-code
resources: ./resources.yaml
imports:
  - "@nodrail/read-only"
jobs:
  tidy-docs:
    on: [{ manual: {} }]
    runs_on: local
    agent: lead
    host: claude-code
    brief:
      template: "Fix broken links in docs/ and say what you changed."
```

```yaml resources.yaml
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

```markdown lead.md
Do the work in your brief, then stop.
```

## Full example

A labelled issue starts the lead on GitHub Actions, one run per issue at a time, with a token that may push and open pull requests; a weekly schedule runs a scorecard job that reads a saved query.

```yaml nodrail.yaml
kind: nodrail.project/v1
runtime: claude-code
resources: ./resources.yaml
imports:
  - "@nodrail/read-only"
keys:
  issue:
    from: [env:NODRAIL_ISSUE, "branch:(gh-\\d+)"]
queries:
  failed-qa: { agent: qa, where: { verdict: fail }, since: 7d }
jobs:
  fix-issue:
    on:
      - manual: {}
      - github: { issues: [labeled], if: { label.name: agent } }
    runs_on: github-actions
    github: { permissions: { contents: write, pull-requests: write } }
    agent: lead
    host: claude-code
    brief:
      template: |
        Fix issue #{{ event.issue.number }}: {{ event.issue.title }}

        {{ event.issue.body }}
      fields: { issue: "gh-{{ event.issue.number }}" }
    secrets: [ANTHROPIC_API_KEY]
    timeout_minutes: 60
    retry: { max: 1, on: [failed, timed_out] }
  weekly-qa-notes:
    on:
      - schedule: { cron: "0 6 * * 1" }
      - github: { workflow_run: [completed], workflows: [CI] }
    runs_on: github-actions
    team: delivery
    host: claude-code
    brief:
      template: |
        Summarize what QA failed on this week ({{ inputs.failed.count }} steps):

        {{ inputs.failed }}
      inputs:
        failed: { query: failed-qa, limit: 20, since: 7d, source: cloud }
    secrets: [ANTHROPIC_API_KEY]
    timeout_minutes: 30
connect:
  url: https://app.nodrail.com
  workspace: acme
  environment: development
  decide: cloud
```

```yaml resources.yaml
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: lead }
spec: { instructions: ./lead.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: qa }
spec: { instructions: ./qa.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Team
metadata: { name: delivery }
spec:
  entry: lead
  members: [lead, qa]
  handoffs: [{ from: lead, to: qa }]
```

```markdown lead.md
Do the work in your brief. Have QA check it before you push.
```

```markdown qa.md
Run the tests and report pass or fail.
```

A job on your own launcher, which gets the brief on stdin:

```yaml nodrail.yaml
kind: nodrail.project/v1
runtime: claude-code
resources: ./resources.yaml
imports:
  - "@nodrail/read-only"
jobs:
  sandboxed-fix:
    on: [{ manual: {} }]
    runs_on: command
    command: [./ops/launch-in-k8s.sh, --queue, agents]
    agent: lead
    host: claude-code
    brief:
      template: "Fix {{ event.issue.title }}"
```

## Fields

| Field                                           | Type                                                         | Default                  | Meaning                                                                                                                                                                                                                                                                           |
| ----------------------------------------------- | ------------------------------------------------------------ | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `jobs.<name>`                                   | object                                                       | none                     | One job: lowercase letters, digits and `-`.                                                                                                                                                                                                                                       |
| `jobs.<name>.on[]`                              | 1 to 10 triggers, one kind each                              | required                 | What starts it.                                                                                                                                                                                                                                                                   |
| `jobs.<name>.on[].manual`                       | `{}`                                                         | none                     | A person or CI runs `nodrail job run <name>`; on GitHub Actions, the workflow's `workflow_dispatch`.                                                                                                                                                                              |
| `jobs.<name>.on[].schedule.cron`                | five cron fields                                             | required                 | A schedule, read by GitHub in UTC. Only for `runs_on: github-actions`.                                                                                                                                                                                                            |
| `jobs.<name>.on[].github`                       | object                                                       | none                     | A GitHub event. Only for `runs_on: github-actions`.                                                                                                                                                                                                                               |
| `jobs.<name>.on[].github.issues[]`              | GitHub's activity types, such as `opened`, `labeled`         | none                     | The `issues` activity types that start it. `nodrail policy lock` refuses a type GitHub doesn't send.                                                                                                                                                                              |
| `jobs.<name>.on[].github.issue_comment[]`       | activity types                                               | none                     | The `issue_comment` types.                                                                                                                                                                                                                                                        |
| `jobs.<name>.on[].github.pull_request[]`        | activity types                                               | none                     | The `pull_request` types.                                                                                                                                                                                                                                                         |
| `jobs.<name>.on[].github.pull_request_review[]` | activity types                                               | none                     | The `pull_request_review` types.                                                                                                                                                                                                                                                  |
| `jobs.<name>.on[].github.workflow_run[]`        | activity types                                               | none                     | The `workflow_run` types; needs `workflows`.                                                                                                                                                                                                                                      |
| `jobs.<name>.on[].github.workflows[]`           | exact workflow names, 1 to 10                                | none                     | With `workflow_run`: whose runs start it.                                                                                                                                                                                                                                         |
| `jobs.<name>.on[].github.if.<field>`            | text, a whole number, a boolean, or a list of them           | none                     | Event fields that must hold, by dot-separated name; a list means any. No expressions. On a public repository, `issues`, `issue_comment` and `pull_request_review` triggers need an `if` that keeps them to people the repository chose (`author_association`), or a `label.name`. |
| `jobs.<name>.runs_on`                           | `local`, `github-actions` or `command`                       | required                 | Where it runs.                                                                                                                                                                                                                                                                    |
| `jobs.<name>.agent`                             | the started Team's entry                                     | one of `agent` or `team` | Who works: the session starts as the project's Team, so this is its `entry`.                                                                                                                                                                                                      |
| `jobs.<name>.team`                              | the Team the project starts                                  | one of `agent` or `team` | Or name the team.                                                                                                                                                                                                                                                                 |
| `jobs.<name>.host`                              | `claude-code` or `codex`                                     | required                 | The host started headless, one of the project's runtimes. A `github-actions` job can't use Codex, which runs a project's hooks only once a person trusts them.                                                                                                                    |
| `jobs.<name>.brief.template`                    | text with `{{ path }}` placeholders, at most 20,000          | required                 | The prompt: `{{ event.<path> }}` from the event file, `{{ job.name }}`, `{{ job.trigger }}`, `{{ inputs.<name> }}` (also `.ids`, `.count`). Plain substitution, no expressions; values are untrusted text.                                                                        |
| `jobs.<name>.brief.fields.<key>`                | a template, at most 200                                      | none                     | A value for a declared [key](keys.md), whose first source must be `env:`. Its run limits then apply.                                                                                                                                                                              |
| `jobs.<name>.brief.inputs.<name>`               | object, at most 8                                            | none                     | A [saved query](queries.md) read before the brief is filled.                                                                                                                                                                                                                      |
| `jobs.<name>.brief.inputs.<name>.query`         | a saved query's name                                         | required                 | The query.                                                                                                                                                                                                                                                                        |
| `jobs.<name>.brief.inputs.<name>.limit`         | 0 to 200 (100 from Cloud)                                    | `50`                     | The newest matching steps listed; `0` for a scorecard's rows alone.                                                                                                                                                                                                               |
| `jobs.<name>.brief.inputs.<name>.since`         | a window such as `24h`, `7d`, at most `90d`                  | the query's              | Its window.                                                                                                                                                                                                                                                                       |
| `jobs.<name>.brief.inputs.<name>.source`        | `local` or `cloud`                                           | `local`                  | This machine's run ledger, or the control plane (needs `connect`). A `github-actions` job can't read `local`: its runner starts with an empty ledger.                                                                                                                             |
| `jobs.<name>.secrets[]`                         | environment variable names, at most 20                       | none                     | What the job needs, by name only. `nodrail job run` refuses to start without one.                                                                                                                                                                                                 |
| `jobs.<name>.command[]`                         | argument list, 1 to 64                                       | none                     | A `runs_on: command` job's launcher; it gets the brief on stdin. No shell reads it.                                                                                                                                                                                               |
| `jobs.<name>.github.permissions.<scope>`        | `read` or `write`, for `contents`, `issues`, `pull-requests` | read the code only       | What the workflow's token may do.                                                                                                                                                                                                                                                 |
| `jobs.<name>.github.outsiders`                  | boolean                                                      | `false`                  | Let people the repository doesn't trust start it with an event.                                                                                                                                                                                                                   |
| `jobs.<name>.changes[]`                         | Skill file paths from the project folder                     | none                     | Setup files the job's own session may change, which the hook otherwise keeps from every agent. Not for `runs_on: command`.                                                                                                                                                        |
| `jobs.<name>.timeout_minutes`                   | 1 to 1440                                                    | `60`                     | Per attempt; then the host and everything it started are ended. A workflow's attempts plus 15 minutes of setup must fit GitHub's 360.                                                                                                                                             |
| `jobs.<name>.retry.max`                         | 0 to 3                                                       | required                 | More attempts.                                                                                                                                                                                                                                                                    |
| `jobs.<name>.retry.on[]`                        | `failed`, `timed_out`                                        | required                 | The outcomes that start one.                                                                                                                                                                                                                                                      |

## How it is enforced

- `nodrail job run` refuses to start unless the host enforces the locked policy here. It renders the brief, sets `NODRAIL_RUN`, the keys and a one-time job token, starts the host headless with the brief on stdin (`claude -p --permission-mode dontAsk`, or `codex exec` in its `workspace-write` sandbox), enforces the timeout and retries, and records `run.started` and `run.finished` in the run ledger. It exits with the outcome: `succeeded` 0, `failed` or `stopped` 1, `refused` 3 (a run limit on its key was full), `not_started` 4, `timed_out` 124.
- Nobody is there to answer a prompt, so the hook is the authority on every call: it approves what the policy allows, only in the job's own verified session, and every other call is refused.
- In a project connected with `decide: cloud`, each attempt is reported to the control plane, which shows the run's job, trigger, inputs and outcome, and can send a [notification](notifications.md) when an attempt ends.
- The generated workflow is checked by GitHub's own `on:` and `if:`, then again by `nodrail job run`, which starts nothing for an event no trigger takes.

## Commands

- `nodrail job run <name> [--event file.json] [--dry-run]`: run a job here, or show what it would run.
- `nodrail plan` lists each job: where it runs, what starts it, what each input reads.

## See also

- [Jobs](../jobs.md): the brief, inputs, triggers and who can start them, GitHub Actions, your own launcher, exit codes.
- [Learnings](../learnings.md): a weekly job that proposes a Skill change.
- [Webhooks](../webhooks.md): hear when an attempt ends.
