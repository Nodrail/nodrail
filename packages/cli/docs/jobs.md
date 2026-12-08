# Jobs (preview)

A job is work your project declares to start on its own terms: what starts it, who does the work, with what brief, where it runs, and how long it may take. You declare jobs under `jobs:` in `nodrail.yaml`, lock them with the rest of the setup, and start one with `nodrail job run <name>`.

> Every field of a job, with examples: [Job](objects/jobs.md). This page explains how jobs run.

Nodrail doesn't schedule compute or manage machines. A job runs where you already run agents, through a runner that is only an adapter:

- `runs_on: local`: the machine you run `nodrail job run` on, started by a person or a CI step (`manual`).
- `runs_on: github-actions`: a GitHub Actions workflow that `nodrail apply` writes. GitHub is the event engine: the job's `github`, `schedule` and `manual` triggers become the workflow's own `on:`. See [GitHub Actions](#on-github-actions).
- `runs_on: command`: your own launcher (your Kubernetes Job, your sandbox's CLI), which `nodrail job run` hands the brief to. See [your own launcher](#on-your-own-launcher).

Nodrail runs no webhook receiver and no GitHub App, and nothing in a job waits for a person. Job lifecycle is recorded in the run ledger of the machine that runs `nodrail job run` (for a workflow, the runner's), and, in a project connected with `decide: cloud`, sent to the control plane, which shows each run's job and how its attempts ended. See [in the control plane](#in-the-control-plane).

## What you can build

Each of these is a job over the primitives every project has, written in its own `nodrail.yaml`:

- **An issue runner.** A labelled issue starts an agent on GitHub Actions, one run per issue at a time, whose branch and draft pull request your rules and gates hold. See [declare a job](#declare-a-job), its key and [run limits](#keys-and-run-limits), and [who can start it](#triggers).
- **Nightly maintenance.** A `schedule` trigger runs a team on a cron, to tidy dependencies, docs or flaky tests, with what it may touch in your rules: for example the [`@nodrail/dependency-updates`](playbooks.md#the-catalog) module's limits under a nightly `schedule: { cron: "0 3 * * *" }`. See [triggers](#triggers).
- **Learnings.** A weekly job reads the lessons and failures of your runs (saved queries as [inputs](#inputs-saved-queries-in-the-brief)) and proposes one change to one Skill as a pull request, citing the steps it learned from, gated on your checks. See [Learnings: improve a Skill from your runs](learnings.md).

To hear when a job's attempt ends, see [webhooks](webhooks.md).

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
      - github: { issues: [labeled], if: { label.name: agent } }
    runs_on: github-actions
    github: { permissions: { contents: write, pull-requests: write } }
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

Here `event.issue.key` is a field your own event carries; a GitHub `issues` event has `issue.number`, `issue.title` and `issue.body`.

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

| Field             | What it says                                                                                                                                                                                                                                                                                                                                       |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `on`              | What starts it, one per entry: `manual: {}` (a person or CI runs `nodrail job run`), `github: { <event>: [<activity types>] }` for `issues`, `issue_comment`, `pull_request`, `pull_request_review` and `workflow_run`, or `schedule: { cron: "0 6 * * 1" }`. `github` and `schedule` start only a `github-actions` job. See [triggers](#triggers) |
| `runs_on`         | `local`, `github-actions` or `command`                                                                                                                                                                                                                                                                                                             |
| `command`         | A `command` job's launcher, as an argument list: `[./ops/launch.sh, --queue, agents]`. No shell reads it                                                                                                                                                                                                                                           |
| `github`          | A `github-actions` job's workflow: `permissions`, what its token may do beyond reading the code: `contents`, `issues` and `pull-requests`, each `read` or `write`; and `outsiders: true`, to let people the repository doesn't trust start it (see [who can start it](#triggers))                                                                  |
| `agent` or `team` | Who does the work, one of the two. See [who the session is](#who-the-session-is)                                                                                                                                                                                                                                                                   |
| `host`            | `claude-code` or `codex`, one of the project's `runtimes`                                                                                                                                                                                                                                                                                          |
| `brief.template`  | The prompt the host gets, with `{{ path }}` placeholders. See [the brief](#the-brief)                                                                                                                                                                                                                                                              |
| `brief.fields`    | Values for declared keys, each a template, by the key's name. See [keys and run limits](#keys-and-run-limits)                                                                                                                                                                                                                                      |
| `brief.inputs`    | Saved queries read before the brief is filled, by the name `{{ inputs.<name> }}` places them with. See [inputs](#inputs-saved-queries-in-the-brief)                                                                                                                                                                                                |
| `secrets`         | Environment variables the job needs, by name only. `nodrail job run` refuses to start when one isn't set. Values never go in `nodrail.yaml`, and `--dry-run` shows names only                                                                                                                                                                      |
| `changes`         | Setup files the job's own session may change, which the hook otherwise keeps from every agent: Skill files, by their paths from the project folder. See [changing a Skill](#changing-a-skill-changes)                                                                                                                                              |
| `timeout_minutes` | 1 to 1440, 60 by default. At the timeout the host and every process it started are ended                                                                                                                                                                                                                                                           |
| `retry`           | `max` (0 to 3) more attempts, `on` the outcomes that start one: `failed`, `timed_out`                                                                                                                                                                                                                                                              |

What `nodrail plan` says of jobs on this page (where each runs, what starts it, what each input reads) is in its full plan: in a project connected with `decide: cloud`, `nodrail plan` shows a summary, and `nodrail plan --details` those lines.

`nodrail policy lock` refuses a job with an unknown field, a template that isn't one, an agent or team that isn't declared, a host the project doesn't set up, or a field that names no declared key, or a key whose first source isn't `env:`, and an input as [below](#inputs-saved-queries-in-the-brief). The keys are the ones the compiled policy declares, the same set the hook reads. Every message names the job and the fix.

### Who the session is

`nodrail job run` starts the host as `nodrail apply` set it up, so the session is the started team's entry, and the policy hook judges it as that agent. A job therefore names either the team the project starts (`team:`) or that team's entry (`agent:`). Another agent, or any agent in a project that starts no team, is refused at lock time, with the fix.

## The brief

The template is filled by plain substitution, in one pass:

- `{{ event.<path> }}` reads the event file given with `--event`, by dot-separated field names and list positions (`{{ event.labels.0.name }}`).
- `{{ job.name }}` and `{{ job.trigger }}` (`manual`, `github` or `schedule`: what started this run) are the job's own.
- `{{ inputs.<name> }}`, `{{ inputs.<name>.ids }}` and `{{ inputs.<name>.count }}` are what an [input](#inputs-saved-queries-in-the-brief) read. A field (`brief.fields`) can't name one: it gives a key its value before any input is read.
- Nothing else: no expressions, filters, defaults or code. A placeholder that isn't a path is refused at lock time.
- A path that leads nowhere, or to an object, a list or null, stops the run before anything starts, with the path named. It never becomes an empty string.
- Values are untrusted text. What a value holds is never read as a placeholder, so `{{` in an issue title stays text. Control characters, the byte order mark, bidirectional overrides and isolates (U+202A to U+202E, U+2066 to U+2069) and tag characters (U+E0000 to U+E007F) are removed; tabs and line breaks stay. Each value is cut at 20,000 characters, never inside a character, with a note saying how much was cut, and a brief over 100,000 characters is refused.
- The event file is a JSON object of at most 1 MiB.

## Inputs: saved queries in the brief

An input is a [saved query](cli.md#querying-steps) (`queries:` in `nodrail.yaml`) that `nodrail job run` reads before it fills the brief, the way `nodrail runs query <name>` reads it. The query is the one the locked `nodrail.yaml` saves, read from the same bytes the lock was checked against: like the job, an edit since `nodrail policy lock` starts nothing until it is locked. Any saved query can be one: Nodrail gives none a meaning. A job that writes up lessons, for example:

```yaml fragment
queries:
  held-gates: { where: { state: invalid }, since: 30d }
  qa-by-revision:
    { agent: qa, group_by: revision, measures: [count, first_pass] }

jobs:
  lessons:
    on: [{ manual: {} }]
    runs_on: local
    team: crew
    host: claude-code
    brief:
      template: |
        Read what went wrong and propose one change to the qa Skill.

        {{ inputs.held }}

        {{ inputs.card }}

        Cite each step you use, from this list:
        {{ inputs.held.ids }}
      inputs:
        held: { query: held-gates, limit: 50 }
        card: { query: qa-by-revision, limit: 0, since: 14d }
```

| Field    | What it says                                                                                                                                   |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `query`  | The saved query, by name                                                                                                                       |
| `limit`  | The newest this many matching steps are listed, 0 to 200 (50 by default); 0 lists none, for a scorecard's rows alone. Over its `list`          |
| `since`  | Its window, over the saved query's: `24h`, `7d`, up to `90d`                                                                                   |
| `source` | `local` (the default): this machine's run ledger. `cloud`: the control plane, as `nodrail runs query --source cloud` reads it, up to 100 steps |

A job has at most 8 inputs, each named with lowercase letters, digits and `_`. `nodrail policy lock` refuses an input whose query `nodrail.yaml` doesn't save, a placeholder that names an input the job doesn't declare, `source: cloud` in a project that isn't connected (`connect:`) or with a `limit` over 100, and `source: local` in a `runs_on: github-actions` job: its runner starts each run with an empty ledger, so the job would always read nothing. `nodrail plan` says what each input reads.

**Cloud's token.** `nodrail job run` reads a `source: cloud` input with `NODRAIL_TOKEN` (or your `nodrail login`), a token the control plane takes for `GET /api/v1/runs/steps`; one that only reads is enough. That token is the runner's: the host it starts doesn't get `NODRAIL_TOKEN` in its environment (as it never gets the job's own token), unless the job lists it under `secrets` for the agent's own use, such as the hook's [remote evidence](../../sdk/docs/runs.md); `nodrail plan` says so when the hook asks Cloud about evidence and a job reading Cloud doesn't list it. Withholding it is environment hygiene, not isolation: the host runs as the same user as `nodrail job run`, and a process of that user can read its parent's environment. Use a token that only reads. A `github-actions` job's workflow passes the repository secret named `NODRAIL_TOKEN` to `nodrail job run` without listing it under `secrets` (a fixed name: a lock can't see a repository's secrets, so there is nothing to check there), and, as with any secret, skips forks' pull requests. Add that secret before the job runs; without it the input can't be read and the run ends `not_started`, saying so.

**An environment's steps.** A Cloud input reads the whole environment the project is connected to, as `nodrail runs query --source cloud` does: every project and machine there, not only this one's. The control plane has no per-project filter for the step query yet; to read one project's steps, connect it to an environment of its own, or narrow the saved query by agent or a key.

**Where an input reads.** Where you say, never chosen for you: an input reads the same place each run, so the same query over the same records gives the same brief. Locally it reads everything this machine's ledger keeps; from Cloud, only what the control plane keeps, which is what each contract shares (`share: cloud`).

**In the brief.** `{{ inputs.<name> }}` is one block of text: a heading line (the input, its query, where it read, its window, how many steps it lists and its grouping), any note the answer has, then each row and each listed step as one line of JSON with its keys in order, newest step first. A step's line holds its run, step, time and record (`agent`, `verdict`, `state`, `contract`, `revision`, `findings`, `usage` and a declared receipt's `value`). It is [untrusted text](#the-brief), as an event's values are: what an agent wrote is never read as a placeholder or an instruction, and control, bidirectional and tag characters are removed from every string, keys included. Each string is cut at 2,000 characters, saying how much was cut. An input's block is at most 20,000 characters, and all inputs' together 60,000: lines past the room are left out, the last line says how many, and an input after the room is spent gets its heading alone. With nothing matched, the block says `[nothing matched]`; it is never an error.

`{{ inputs.<name>.ids }}` lists the steps shown in the block, one a line, each `<run>#<step>` as a JSON string (a run's name can hold anything, so it is quoted and escaped), so the agent can cite its sources (a pull request body, for one); `{{ inputs.<name>.count }}` is how many steps it listed.

**A job that runs elsewhere.** A `command` job's launcher, and whatever it starts, may be on another machine, so it gets only what may leave this one, as the control plane would keep it:

- Each step's line and `{{ inputs.<name>.ids }}` name its run by its ref (the first 32 hex characters of the SHA-256 of the run's name, as reports name runs), never the name, which can hold a key kept here; the same for a Cloud input's steps. The attempt's provenance keeps the names: this machine's ledger shows them, and a report to the control plane hashes each once, so its steps link there.
- A declared receipt's value only when it was read with the contract the agent has now: the step records that contract's digest, and a value read under an older contract of the same name (a field that was free text and is an integer now, or one that was local and is shared now) keeps nothing, nor does a step from before the digest was recorded. A value read under the contract now is checked against it again, and one that isn't one of its values keeps nothing. Then only the fields that contract shares (`share: cloud`, free text local unless it says so, classified fields never, a value of the wrong type never), and its verdict, findings and usage read from those. A receipt the agent's contract now doesn't read keeps no value, verdict, findings or usage.
- A fixed receipt's verdict, its findings as a count, and its usage.
- Rows only when grouped by what may leave, a plain field (`agent`, `state`, `contract`, `revision`) or a key declared `share: cloud`, and measuring only counts. Rows grouped or summed by a receipt's value, a key kept here, or usage (`usage.tokens`, `usage.usd`: a row adds up steps whose contract may keep usage local, then or now, which it can't tell apart) are left out, and the block says so. A listed step's own usage goes when its contract shares it.

Nodrail drops these rather than refusing such a job at lock time: a lock can only see declarations, while the drop applies to each record actually sent, including ones recorded under an older contract, and keeps nothing it can't vouch for. `nodrail plan` says so for each such input. A `local` job gets everything its inputs read, with the runs' names.

**Provenance.** Each attempt's `run.started` records what its inputs read: each input's name, its query, the query's digest (SHA-256 of the saved query as `nodrail runs query` checks it, so a changed query is another digest), where it read, how many steps it listed, and the run and step of up to 50 of those shown. Ids and counts only, never a value. `nodrail-policy runs show <run>` and `nodrail runs query --list` show them; in the control plane, see [below](#in-the-control-plane).

An input that can't be read (the ledger, the control plane, a token) ends the run `not_started` with the input named, before anything is recorded.

## Changing a Skill: `changes`

The hook keeps the setup's files from every agent, whatever the rules say: `nodrail.yaml`, its lock, the rules, the resources, and each agent's instructions and Skills (`.nodrail/protected.txt`). An agent that could rewrite an agent's definition could make itself that agent. A job that proposes a change to a Skill, such as [learnings](learnings.md), lists the files its session may change:

```yaml fragment
jobs:
  learnings:
    changes: [agents/skills/qa-checklist/SKILL.md]
```

- **Which files.** `nodrail policy lock` takes only a Markdown file in one of a declared Agent's skills folders, there as written: not through a link, not an Agent's instructions or the host agent file it is read from. Paths are written from the project folder, with no `./`, `..`, leading `/`, dot folder (`.claude`, `.nodrail`, `.github`) or wildcard, so `nodrail.yaml`, the lock, the rules, the hook's settings and the job workflows can never be listed. At most 20. A `runs_on: command` job can't have `changes`: its launcher's side has no session of the job's. Instructions aren't allowed: they say who the agent is and carry what `apply` writes for its contracts, and a Skill is all a job needs to propose guidance.
- **Only in the job's own session.** `nodrail job run` records the list in the attempt's `run.started`, in the run ledger, which agents can't write. The hook lifts its guard only for a session it has verified as that attempt, by the attempt's token (see [run a job](#run-a-job)), while the attempt runs and before its deadline. Any other session, an attempt that has ended, or one with another token, gets the guard as always.
- **Only those files, by their own name, and only to write, edit, read or stage them.** A file tool that writes or edits (Write, Edit, MultiEdit) a listed file is no longer refused by the guard. In the shell, only three commands may name it, each alone and naming that file and nothing else: `cat <file>`, `git add <file>` (or `git add -- <file>`) and `git diff -- <file>`. Any other command that names it, its folder or the setup is refused as in any session: a chain (`ln -sf … && cp …`), one after `cd` (`cd agents/skills/qa && ln -sf ../../lead.md SKILL.md`), `ln`, `cp`, `mv`, `rm`, `git mv`, `git checkout`, `sed -i`, a redirect. A file tool or command naming it with `..`, through a link (a link to the file, to a folder on the way, or to the project folder), by a second name (a hard link), or by a wildcard is refused too, and so is everything else on the list, the listed file's folder included. Claude Code resolves a file tool's path before its hooks see it, so there an Edit of `agents/skills/../skills/qa/SKILL.md` reaches the hook as the listed file itself and is lifted; a link is still refused, and the shell's words are read as written. A listed name that is now a link to another file lifts nothing. A delete, a notebook edit and a patch (Codex's `apply_patch`, which names its files in its text) are never lifted.
- **Checked before every call, and at the end.** The guard reads one call at a time, and two calls a host runs at once are each read before either runs. So as each attempt starts, `nodrail job run` records a digest of every file on the protect list, the listed files by kind only (a plain file with one name, or not), in the attempt's `run.started` (`guarded`). Before each of the session's calls the hook takes it again: once anything else on the list changed, or a listed file became a link, a folder or a second name, the lift is gone and every call is refused, saying why. When the host exits, `nodrail job run` takes it once more and ends the attempt `failed`, saying a protected file changed, whatever the host's exit code, and never tries it again (a retry would start from the changed setup). A run with `changes` but no `guarded` lifts nothing: its protect list couldn't be read, or it names more than 5000 files and folders, too many to compare (`nodrail job run` says which). The list's files (`nodrail.yaml`, the lock, the rules) are read before its folders. What Claude Code writes on its own under `.claude` and no policy reads, its agent memory (`.claude/agent-memory`, `.claude/agent-memory-local`) and worktrees (`.claude/worktrees`), isn't compared, unless the protect list names something inside them.
- **It detects; it doesn't undo.** The digest finds a change after it was made; it doesn't stop it, and nothing is put back. With `runs_on: github-actions` the runner is thrown away with what it wrote. With `runs_on: local`, whatever the session wrote stays in your working tree: the attempt ends `failed` and says so, and `git status` shows what changed.
- **The rules still decide.** The lift only stops the guard from refusing the call. A rule must still allow it, and every deny wins, as do Claude Code's own `permissions.deny`. In a job's session, a call no rule allows is refused.
- **The lock, after the change.** A changed Skill no longer matches `nodrail.lock.yaml`. The session keeps the policy it started with until it ends: `nodrail job run` checked the lock before it started, and the hook reads the policy `apply` installed, never the Skill. Nothing the change says takes effect until a person runs `nodrail policy lock`, reviews it and commits the lock, which is how the change reaches the next run: a job refuses to start on a clone whose lock doesn't match.

## Keys and run limits

Each entry under `brief.fields` gives the [declared key](cli.md#recipe-group-work-by-issue-key) of the same name its value. The key's first source must be `env:`: `nodrail job run` sets that variable for the host, and the first source wins over any later one (a branch, a brief), so the hook pins the job's value and the key's [run limits](../../sdk/docs/rules.md#run-limits-and-path-locks) apply. `nodrail policy lock` refuses a key that reads another source first and says which to move. A value must be a valid key value matching the key's `pattern`, and can't hold `:`, or the run doesn't start.

The run is named `job:<name>:<values>`, the field values in order joined by `:` (`job:fix-issue:ENG-123`), so runs of one job on one issue share a history. A job without fields gets a fresh id each time (`job:tidy:3f0c…`), never a timestamp; in its GitHub Actions workflow, the GitHub run attempt (`job:tidy:github-9001-1`). `nodrail job run` sets `NODRAIL_RUN` to it and pins the key values in the run before the host starts, so the run shows `issue ENG-123` even when the agent makes no call.

Before each attempt, `nodrail job run` reads this clone's run limit leases with the same count the hook's admission makes. When a limit that counts sessions or runs per one of the job's keys is full, the job is `refused`: the host never starts, and the command says which run holds the key, as the hook would. Two starts at the same moment can both pass this check; the hook still counts every call, and refuses the later session's calls. When the hook refuses a job's call for a full run limit, it records `run.limited` in the run, and the attempt ends `refused` whatever the host's exit code. In a project connected with `decide: cloud`, the control plane counts the limits and the hook asks it; the local check is skipped, and the hook's refusal still ends the attempt `refused`.

Before a retry, `nodrail job run` gives back the leases of the sessions the ended attempt started (on its run, between its start and its end), so the retry isn't refused on its own account while a dead session's lease runs out.

## Triggers

Each entry under `on` is one trigger:

- `manual: {}`: a person or a CI step runs `nodrail job run <name>`. In a `github-actions` job, it is the workflow's `workflow_dispatch`, so you start it from the Actions tab or with `gh workflow run nodrail-job-<name>.yml`.
- `github: { <event>: [<activity types>] }`: a GitHub event, by GitHub's own names: `issues`, `issue_comment`, `pull_request`, `pull_request_review` and `workflow_run`, each with the activity types that start it (`issues: [opened, labeled]`). `nodrail policy lock` refuses a type GitHub doesn't send for that event. `workflow_run` also names the workflows whose runs start it, by their exact names (no patterns): `{ workflow_run: [completed], workflows: [CI] }`. Each `workflow_run` trigger takes only the runs of the workflows it names, even when another trigger of the job names others.
- `schedule: { cron: "0 6 * * 1" }`: five cron fields, which GitHub reads in UTC.

A `github` trigger can add `if`, which event fields must hold, by dot-separated names: `if: { label.name: agent }`. A value is text, a whole number or `true`/`false`; a list means any of them (`if: { comment.author_association: [OWNER, MEMBER, COLLABORATOR] }`); every field listed must match. There are no expressions, and a value can't hold `${{`. A field is read and compared as GitHub's expressions read and compare it, so `nodrail job run` takes the events GitHub's filter let through: field names ignoring case, text ignoring case, a missing field as null, and values of different types as numbers (`null` and `false` are 0, `"5"` is 5), so `if: { pull_request.draft: false }` also takes an event without the field. An object or a list equals nothing.

The workflow turns these into GitHub's own `on:` and a job `if:`, so GitHub doesn't even start a runner for an event the job doesn't take. The job `if:` holds each trigger's `if`, the workflows each `workflow_run` trigger names, the built-in gates below, and, when the job has `secrets`, a skip of pull requests and reviews from other repositories (`github.event.pull_request.head.repo.full_name == github.repository`): GitHub gives a fork's runs no secrets, so the job couldn't start. `nodrail job run` then checks the event again (`--github-event` names it, `--event` is its file) and runs only when a trigger takes it, else it exits 4 and starts nothing.

**Who can start it.** On a public repository anyone can open an issue, comment, review a pull request, or start a run of your workflows from a fork, and the job would run with the repository's secrets and token on a brief they wrote. So `nodrail policy lock` refuses a trigger anyone can fire, unless its `if` keeps it to people the repository chose:

| Event                 | Kept to people the repository chose by                                                                                                                                                   |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `issues`              | `if: { issue.author_association: [OWNER, MEMBER, COLLABORATOR] }` (or fewer of them), or `issues: [labeled]` alone with a `label.name` in its `if`: only people with triage rights label |
| `issue_comment`       | `if: { comment.author_association: [OWNER, MEMBER, COLLABORATOR] }` (or fewer)                                                                                                           |
| `pull_request_review` | `if: { review.author_association: [OWNER, MEMBER, COLLABORATOR] }` (or fewer): anyone can review a pull request, even one from this repository's own branches                            |

What those values mean is GitHub's: `OWNER` owns the repository, `MEMBER` is a member of the organization that owns it, whatever their access to this repository, and `COLLABORATOR` is someone invited to it, who may only be able to read it. They are people the repository chose, not necessarily people who can push; keep the list to `OWNER` or `OWNER` and `MEMBER` where that matters.

A label counts because only people with triage rights add one. Don't let an issue template apply the label that starts a job (`labels:` in `.github/ISSUE_TEMPLATE`): then anyone who opens an issue from that template adds it.

Two triggers have their gate built in, with no `if` to write:

- **`pull_request`**: a pull request from this repository's own branches is from someone who can push to it; one from a fork gets no secrets and a read-only token, and a job with `secrets` skips it, as above.
- **`workflow_run`**: the run it follows must be of this repository's own branches (`workflow_run.head_repository.full_name` is the repository the workflow runs in, `github.repository`) and started by `push`, `pull_request`, `schedule`, `workflow_dispatch` or `merge_group`. A fork's run is refused, and so is a deleted fork's, whose head repository is null. A repository that is itself a fork works: its own branches are its own. A workflow that runs on an issue, a comment or `pull_request_target` runs on this repository's branch for whoever sent the event, so a run of it would pass the repository check; that is why the starting event is checked too.

`nodrail job run` checks these gates strictly, not with `==`: a missing or null head repository is refused, and it must be the repository `GITHUB_REPOSITORY` names.

To let anyone start a job anyway, for example in a private repository where everyone who can open an issue is trusted, or for a `workflow_run` of a workflow started by other events, say so: `github: { outsiders: true }` lifts the lock's refusal and the `workflow_run` gate (a job with `secrets` still skips other repositories' pull requests). GitHub runs `issue_comment` and `workflow_run` workflows with the repository's secrets, even for an outsider's comment or a fork's run; the workflow checks out your default branch and runs no code the event brings, but the brief is still the event's. The policy hook holds the agent to your rules whatever the brief says.

**Pull request events check out the pull request.** For `pull_request` and `pull_request_review`, `actions/checkout` checks out the pull request's merge commit, so `nodrail.yaml`, `nodrail.lock.yaml` and the policy the job runs under are the pull request's, not your default branch's. Whoever can push to that branch chooses the rules the agent runs under; keep such jobs to branches people you trust push to, and review changes to the setup files in pull requests.

## On GitHub Actions

For each `runs_on: github-actions` job, `nodrail apply` writes `.github/workflows/nodrail-job-<name>.yml`, and owns it like the other files it writes: `plan` shows it (`+`, `~`, `-`), `status` reports it edited or removed, `destroy` takes it out, and a file you edited is yours (`!`) until you put it back. A workflow that is already there as `apply` would write it, but that this clone's `apply` didn't write (one committed from another clone, or one `destroy` left as yours), stays yours: `plan` marks it `=` and says so, and `destroy` leaves it. Commit it: GitHub runs workflows from the repository. `nodrail plan` says, for each job, where it runs and what starts it there.

The workflow:

- **Starts** on the job's triggers, as above, in one job named `nodrail job run <name>` on `ubuntu-latest`.
- **Asks for the least access.** The workflow's own `permissions` are empty; the job's token reads the code (`contents: read`) and gets only what `github.permissions` declares. When it may write anything, the token is in the agent's environment as `GH_TOKEN`, for `gh`. With `contents: write`, a step before the agent's runs `gh auth setup-git`, so `git push` uses that same token through `gh`, and no rule has to let an agent change git's credentials. The checkout keeps no credentials. The job that runs the agent never gets an OIDC token (`id-token`): anything in it can read its runner's environment and memory, so a token it could ask for would let the agent mint tokens for any audience. In a project connected with `decide: cloud`, two small reporting jobs around it hold one each, to send the job's lifecycle ([below](#in-the-control-plane)). An unconnected project's workflow has one job and asks for no `id-token`. With `contents: write`, protect your default branch: a ruleset that blocks its deletion and force pushes and requires a pull request and its review ([how](learnings.md#protect-your-default-branch-first)). Rules judge a push by its words; only GitHub decides what it does to `main`.
- **Runs one at a time per key.** Its `concurrency` group, set on the job under its `if:` so that an event the filter skips never takes the place of a run waiting in the group, is the job and its `brief.fields` values, as GitHub has them (`nodrail-job-fix-issue-${{ github.event.issue.number }}`), and never cancels a run in progress: two runs for one issue wait for each other. Each runner has its own run ledger, so this is what holds runs on one key apart across runners; a key's [run limits](#keys-and-run-limits) count only within one runner, unless the project decides in the control plane (`decide: cloud`). A field template that isn't text and placeholders, or a job without fields, makes the group the job alone. GitHub keeps one run waiting per group: a newer one replaces it.
- **Ends in time.** `timeout-minutes` is every attempt (`timeout_minutes` × (1 + `retry.max`)) plus 15 minutes to set up; `nodrail policy lock` refuses a job that would need more than GitHub-hosted runners' 360.
- **Passes secrets by name.** Each of `secrets` is the repository's (or organization's) secret of that name, in the environment of the two nodrail steps only. The workflow names no GitHub environment.
- **Uses pinned actions only**: `actions/checkout` and `actions/setup-node`, each by full commit. Nothing from the event is ever written into a script: the event reaches `nodrail job run` as the file GitHub writes (`$GITHUB_EVENT_PATH`). The generated workflows pass [zizmor](https://docs.zizmor.sh) with the auditor persona. It notes, in the file, why it ignores each of its findings: `issue_comment` and `workflow_run` (no event code runs), secrets outside an environment (see above) and the npm install without a lockfile (see below).
- **Sets the host up as on your machine, then runs the job:**
  1. Node, `tested: node` when you declare it, else Node 22.
  2. Installs `@nodrail/cli@<this nodrail's version>` and `@anthropic-ai/claude-code@<version>` into a folder of their own (`$RUNNER_TEMP/nodrail`), before any secret is in the environment: `npm install --ignore-scripts`, then `npm audit signatures`, which checks the registry signature of every package installed (npm can't for a global install, hence the folder), then `npm rebuild @anthropic-ai/claude-code`, Claude Code's own install script, which places its native binary from the platform package just checked (Claude Code doesn't run without it). Then `$RUNNER_TEMP/nodrail/bin` gets links to `nodrail` and `claude` alone, and only that folder goes first on `PATH`, so no other command the packages install can stand in for `git`, `gh` or anything else the agent runs. Only these two packages are pinned: what they depend on resolves when the workflow runs, as a workflow has no lockfile of its own. The host's version is `tested: claude-code` when you declare it, else 2.1.328, the version this release was verified live with ([compatibility](compatibility.md)). The nodrail version is the one that ran `apply`; a newer nodrail rewrites the workflow (`~` in `plan`).
  3. `nodrail apply --runtime claude-code --yes`, with that folder first on `PATH`: no terminal, so `--yes`, and nothing else is asked (usage telemetry is skipped).
  4. `nodrail job run <name> --event "$GITHUB_EVENT_PATH" --github-event "$GITHUB_EVENT_NAME"`.

`nodrail job run` in the workflow is the same command as on your machine: it refuses unless the host enforces the locked policy there (as `plan --require-active` reads it) and `apply` would change nothing, and the setup guard still refuses `nodrail` to the agent. Run outside a workflow (`GITHUB_ACTIONS` isn't `true`), it refuses a `github-actions` job and says how to start it; `--dry-run` shows it anywhere.

What the checkout needs, for `apply` to set the host up in it:

- `nodrail.yaml`, `nodrail.lock.yaml`, everything they name, and the workflow, committed.
- What `apply` writes for the host (`.claude/`, `.agents/`, `.nodrail/`) holds paths of the machine it ran on, such as where nodrail is installed, so on a fresh runner it differs. Either don't commit it (list it in `.gitignore`), or commit `.nodrail/setup-state.json` with it, so `apply` knows the files are its own to update. A file there that nodrail didn't write stops `apply` (`!`), unless it already holds what `apply` would write: that one stays yours, and `destroy` leaves it.
- A connected project (`connect:`) needs the credential the hook uses, from a secret: `credential: { fromEnv: NODRAIL_CREDENTIAL }` and `NODRAIL_CREDENTIAL` in the job's `secrets`. See [CI and unattended hosts](playbooks.md#ci-and-unattended-hosts).
- `ANTHROPIC_API_KEY` (or what your Claude Code signs in with) in `secrets`.

Codex isn't a `github-actions` job's host yet: Codex runs a project's hooks only once a person trusts them, and nobody has on a fresh runner, so the policy wouldn't hold. `nodrail policy lock` refuses it; run Codex jobs with `runs_on: local` or `command`.

**Workflows the agent writes.** The job workflows are on the list of setup files the hook keeps from agents. A job with `contents: write` could still add another workflow; keep `.github/workflows` out of reach with your rules if the agent shouldn't.

## On your own launcher

A `runs_on: command` job's runner is yours: `command: [./ops/launch.sh, --queue, agents]` is the argument list of a program `nodrail job run` starts in the project folder, with no shell (on Windows, a bare name is looked for on `PATH` only). One exception: Windows starts a `.cmd` or `.bat` file through `cmd.exe`, which reads its command line; nodrail escapes each argument for it, but prefer an `.exe`, `node` with a script, or `powershell -File`. It is how a job runs in your own Kubernetes Job, sandbox or remote machine; isolation, resources and where the agent runs stay with that platform.

`nodrail job run` fills the brief and names the run as for any job, checks the job's `secrets` are set, then starts the launcher:

- **stdin:** the brief.
- **Environment:** this one's, with `NODRAIL_JOB` (the job), `NODRAIL_RUN` (the run), each key's variable (`NODRAIL_ISSUE=ENG-123`), and `NODRAIL_JOB_INFO`, JSON with `job`, `run`, `trigger`, `invocation`, `host`, `agent` or `team`, `keys` and `timeout_minutes`. Your launcher passes on what the other side needs, by name: `NODRAIL_RUN` keeps the run's name there.
- **Bounds:** the timeout ends the launcher and everything it started here, and `retry` starts it again, as for a local job. What it started elsewhere is your platform's to end; pass the timeout on.
- **Outcome:** its exit code. 0 is `succeeded`, 3 `refused`, 4 `not_started` and 124 `timed_out`, the codes `nodrail job run` exits with, so a launcher whose other side runs `nodrail job run` passes the outcome on; any other code is `failed`.

Each of its arguments that is a file in the project, however it is written (`./ops/launch.sh`, `ops/launch.sh`, `.\ops\launch.cmd`, `tools/run.mjs`), is on the list of setup files the hook keeps from agents. What those files read or run in turn (a script the launcher sources, a config it loads) isn't known to nodrail and isn't on the list: protect it with your rules, or name it in `command`.

**What Nodrail guarantees, and what it can't.** Nodrail can't enforce anything on a machine it doesn't run on. On the other side, the rules apply only when the host runs there with nodrail's hook: run `nodrail apply` there first, from the same locked setup. Nodrail checks nothing about that side: it doesn't check the hook enforces the policy there, and its run ledger, run limits and lifecycle there are that machine's. Here it guarantees the brief and run (from the locked setup only), the secrets check, the timeout of what it started, the retries, and the lifecycle in this ledger. The launcher itself isn't judged by any hook: it is your program, run by a person or CI, like `nodrail job run`.

**No job token is passed on.** A local job's token turns the policy's allow into Claude Code's allow, and only for a session whose hook finds the attempt running in its own ledger. The other side has its own ledger, where this run's attempt isn't, so the token would prove nothing there; and handing a live token to a launcher would put it where Nodrail can't see who reads it (a pod spec's environment shows it to whoever can describe the pod). So a `command` job's `run.started` records no token, its launcher gets none (one already in this environment is removed), and no session anywhere is the job's. On the other side, a host started headless (`claude -p`) runs with Claude Code's own permissions, and the hook still denies what the policy denies; a later release may let that side start its own job attempt.

## Run a job

```sh
nodrail job run fix-issue --event issue.json
nodrail job run fix-issue --event issue.json --dry-run
```

A person or a CI step runs it, never an agent: the setup guard refuses every `nodrail` command to agents. It runs in the project folder, from the locked setup only, and, for a `local` or `github-actions` job, only once the host enforces the locked policy there, read the same way as `nodrail plan --require-active`. It refuses otherwise, and nothing starts. A `command` job's host runs on the launcher's side (see [above](#on-your-own-launcher)).

`--github-event <name>` is for a `github-actions` job's workflow: the event GitHub started it on, which must start one of the job's triggers (see [triggers](#triggers)). Without it, the job needs a `manual` trigger.

It starts the host headless, with the brief on stdin rather than in the command line, so no shell reads it and no length limit cuts it. Nobody is there to answer a permission prompt, so the host is started so that nothing prompts and Nodrail's hook is the authority on every call. These are flags on this launch only: no settings file is written.

| Host          | Command line                                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------------- |
| `claude-code` | `claude -p --permission-mode dontAsk`                                                                               |
| `codex`       | `codex exec --sandbox workspace-write --config approval_policy="never" -` (`read-only` when Codex's config sets it) |

- **Claude Code** runs in `dontAsk` mode, which refuses any call that isn't approved and never prompts. The hook approves each call the policy allows, but only in a job's session (see below). A call the policy denies is refused. So is a call that also reads a file no rule covers, and a call no rule covers, even with `unmatched: allow`, which in an interactive session leaves it to Claude Code's prompt. `bypassPermissions` is never used. In every other session the hook stays silent on an allowed call, as before, and Claude Code's own permissions still apply.
- **What Claude Code still decides.** Two of the person's own settings still apply, as checked with Claude Code 2.1.339 (newer than the 2.1.328 a `github-actions` job installs unless `tested: claude-code` names another; declare `tested: { claude-code: 2.1.339 }` to run a workflow with the version checked here). Their `permissions.deny` wins over the hook's `allow`: a denied tool or command stays refused. And when the hook gives no answer for a call, `dontAsk` still runs what the person's settings pre-approve in `permissions.allow` (user settings or `--settings`). That happens with `unmatched: allow` and no rule covering the call, or when the hook fails without blocking or times out. In the same check, a project's `.claude/settings.json` allow list didn't pre-approve a call. With the default `unmatched: deny` and a hook that runs, nothing the policy doesn't allow goes ahead. In a job, a shell command that reads a file is refused when no rule covers the command itself, even if a file rule allows reading that file (`cat src/x` with no rule for it): allow the command explicitly. A call whose run is busy for more than 5 seconds (another hook holds its lock) fails closed: it is denied.
- **Codex** runs in its `workspace-write` sandbox with approvals `never`. The hook denies what the policy doesn't allow, and the sandbox lets commands write in the repository (and temporary folders) and nowhere else. What it refuses fails back to the agent instead of waiting for a person. A job never loosens Codex's own sandbox: when `sandbox_mode = "read-only"` is set at the top of `$CODEX_HOME/config.toml` (else `~/.codex/config.toml`) or of the project's `.codex/config.toml`, it runs `--sandbox read-only`. Profiles aren't read. Codex has no hook `allow` to give, so a job's session changes nothing in its hook's answers.

**Declared checks.** In a project that declares [`checks:`](evidence.md#run-a-project-declared-check-through-mcp), where a rule allows some agent `tool: checks`, the host gets the check runner as an MCP server named `checks`, for this launch only: Claude Code with `--mcp-config=<json>` (one word, beside the project's own servers), Codex with `--config mcp_servers.checks.command=…` and `…args=…` (TOML values). The server is this nodrail, `nodrail mcp --allow-checks`, run from the project folder: it runs only the checks the committed, locked `nodrail.yaml` declares, by name, so a headless host, and a fresh GitHub Actions runner with nobody to add the server, can still meet a gate that waits for runtime-observed evidence. Without a rule allowing `tool: checks`, no agent could call it, so it isn't added. Codex in a read-only sandbox never gets it: the server runs outside Codex's sandbox and runs the project's commands. Which agent may call it is the policy's (`tool: checks`, `operation: nodrail_run_check`); Claude Code also needs its tool search allowed (`tool: claude-code`, `operation: toolsearch`) to load the tool. A check runs your project's own commands (its tests, its scripts) on what was committed, so allowing it to an agent that can change code lets that agent run any code it writes, on the runner, with the job's environment. A server of your own named `checks` in the host's config is the same name: keep one.

**How the hook knows a job's session, and why an agent can't fake one.** `nodrail job run` sets `NODRAIL_JOB=<name>`, `NODRAIL_RUN=job:<name>:…` and a random `NODRAIL_JOB_TOKEN`, new for each invocation, in the session's environment. It records the token's SHA-256 digest in the attempt's `run.started`. The hook treats the session as the job's only when the run's ledger has an attempt of that job, with that token's digest, that hasn't finished. So:

- The environment alone proves nothing. `NODRAIL_JOB=fix NODRAIL_RUN=job:fix:X claude -p …`, run by anyone, gets no `allow` unless it also carries the token of an attempt still running.
- A finished attempt's token proves nothing either.
- The ledger is one of the setup's files, which the policy keeps from every agent, and an agent can't run `nodrail`. It can't write a `run.started` of its own.
- A command an agent runs is a child of its session. Setting a variable there can't reach that session or its hook.

The token is in the environment of the job's own processes, so what runs inside a job's attempt can pass it on, for example to a nested `claude -p`. That nested session is held to the same policy, in the same run, for as long as the attempt runs. Another process that can read the job's environment while it runs (same user) could do the same, so don't run jobs where an agent can read other processes' environments. The marker lifts nothing the policy denies. It only turns the policy's own allow into Claude Code's allow, in a session that would otherwise refuse the call.

The hook the host runs must be this nodrail's: `nodrail job run` refuses to start when `nodrail apply` would still change any file, so an installed nodrail's hook is the very same build. A hook too old to know jobs fails closed. The 0.14.0 hook throws on a run with `run.started` in it and blocks every call, and without its `allow` Claude Code refuses them anyway.

The host's output streams through; with `--json` it goes to stderr and stdout gets the result. `--dry-run` prints the brief, the run, the environment it sets and the command line, and starts nothing. It reads only files, and the control plane for a `source: cloud` input (so it needs the token such an input reads with), and doesn't check the hook.

Each attempt ends in one outcome:

| Outcome       | When                                                                                                                                                                                                                                            | Exit code |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| `succeeded`   | The host exited 0 (a `command` job: [its launcher's exit code](#on-your-own-launcher) says the outcome)                                                                                                                                         | 0         |
| `failed`      | The host exited with another code                                                                                                                                                                                                               | 1         |
| `stopped`     | The run was stopped (`nodrail stop`, a loop guard) before or while it ran, or the command was interrupted                                                                                                                                       | 1         |
| `refused`     | A run limit on the job's key was full: before the host started, or for a call while it ran                                                                                                                                                      | 3         |
| `not_started` | It couldn't start: the job isn't one the locked setup runs here, the event starts none of its triggers, a secret isn't set, the host doesn't enforce the policy here, the host or launcher isn't on `PATH`, or the brief or event can't be read | 4         |
| `timed_out`   | It ran past `timeout_minutes`; the host and every process it started were ended                                                                                                                                                                 | 124       |

A `retry` starts another attempt after an outcome it lists, up to `max` times; the command exits with the last attempt's outcome. A stopped, refused or not started run is never retried.

On an interrupt (Ctrl-C, `SIGTERM`, `SIGHUP`) the host's whole process tree gets `SIGTERM`, then `SIGKILL` 5 seconds later, or at once on a second interrupt. On Windows the tree is ended with `taskkill /T /F` from the system folder. If `nodrail job run` itself is killed with `SIGKILL`, it can end nothing: the host may keep running, its calls still judged by the hook, and its run limit lease held until it runs out. If whoever reads its output goes away (`nodrail job run … | head`), it keeps running and drops what it can't write, so the timeout still ends the host and the outcome is still recorded.

## What is recorded

Each attempt adds events to the run in this machine's ledger:

- `run.started` (`job`, `trigger`, `invocation`, `attempt`, the token's `token` digest, which a `command` job's start doesn't have, its `deadline`, past which nothing runs it, and, for a job with inputs, what they read: `inputs`, see [provenance](#inputs-saved-queries-in-the-brief); for a job with `changes`, the files its session may change, `changes`, and the protected files' digest as it started, `guarded`) when the host or launcher starts.
- `run.session` (`invocation`, `attempt`, `session`) for each session the hook finds carrying the attempt's token.
- `run.limited` (`limit`, `invocation`, `attempt`, `session`) when a run limit refuses one of its calls.
- `run.finished` (`job`, `invocation`, `attempt`, `outcome`, `exit_code`) when it ends.

`invocation` tells apart two `nodrail job run` commands on the same run. An attempt that never started (refused, stopped, not started) records `run.finished` alone. A brief or event that can't be read, or a job the locked setup doesn't run here, records nothing, as the run isn't named yet. The job's key values are pinned as `run.key` events before the host starts. The steps, calls and receipts of the session are recorded by the hook as in any run.

From this release on, a reader skips a ledger line whose event type it doesn't know (`run.` and a name) and reads the rest. Any other line it can't read still stops a decision. Older readers, the 0.14.0 hook and CLI included, don't skip: they fail on a run with job events in it. The listings (`nodrail-policy runs`, `nodrail runs query`) report a run file they can't read and list the others.

- `nodrail-policy runs` lists each run with its job and where it stands: its newest attempt, as it ended or still runs. Another invocation's refusal doesn't hide an attempt that runs. An attempt left without an end past its `deadline` (its runner was killed) shows `unknown`. `nodrail-policy runs show <run>` shows each attempt.
- `nodrail runs query --list <n>` shows, next to each listed step, the attempt it ran in and that attempt's outcome.

## In the control plane

In a project connected with `decide: cloud`, each attempt's start and end reach the control plane. The Activity runs list then shows each run's job and how its newest attempt stands, filtered by job and by outcome (`nodrail runs --job fix-issue --job-outcome failed`, `GET /api/v1/runs?job=…&job_outcome=…`); a run's page shows what started it and each attempt with its outcome, exit code, whom the outcome is from and its GitHub Actions run; `GET /api/v1/insights/jobs?days=7` counts each job's attempts by outcome. An attempt sent a start and no end that is past its deadline shows `unknown`.

What reaches the control plane, per event: the run's key (`job:<name>:<field values>`), the job's name, what started it (`manual`, `github` or `schedule`), where it runs (`local`, `github-actions` or `command`), the invocation and attempt numbers, when it started and its deadline, or when it ended, its outcome and exit code. From a machine, a start also carries what its inputs read, to a control plane that lists `run.inputs`: each input's name, query, digest, source and count, and up to 20 of the steps shown, each by its run's ref (the hash reports name runs by, always: never the run's name, which can hold a key kept on this machine) and its step id (one over 100 characters is left out; the count still says how many). A step of a connected run links because the control plane keeps the same hash of each run's key. A run's page says "Read: 12 steps from query held-gates" under the attempt, each step linked to its run when the run is one the control plane has. `GET /api/v1/runs` gives each attempt's `inputs` with each input's `name`, `query`, `digest`, `source`, `count` and its `steps`, each with the `run_id` it links to here, or null. From a machine, the run's keys declared `share: cloud` come with it, as with the hook's steps; from a workflow, the GitHub repository, run id and run attempt, which the control plane takes from the OIDC token, never from the body, and GitHub's result for the job that ran the agent.

The run's key is how the control plane names a connected run, so it is sent whole, as a connected hook sends every run's key ([keys](../../sdk/docs/runs.md#keys)): a job's field values in it leave whatever their key's `share`. Name a connected job's runs by keys you share, or by none (its run is then `job:<name>:<id>`), when a value must stay on the machine. Everywhere else a run leaves by its ref: inputs' steps, reports, and what a job that runs elsewhere reads.

What never does: the brief, the event, what an input read (only its ids and counts), the job's `fields` values other than through the run key and the keys you share, the environment, secrets, the token or its digest that tells the job's sessions apart, and the host's output. A `github-actions` job's inputs are read in the job that runs the agent, which reports nothing ([below](#from-a-github-actions-jobs-workflow)): their provenance stays in that runner's ledger and in what the agent writes with `{{ inputs.<name>.ids }}`.

To hear about an attempt's end in your own systems (a failed job, say), declare a notification on `job.attempt.finished` that goes to a [webhook](webhooks.md).

### From a machine

For `runs_on: local` or `command`, or any job run by hand, `nodrail job run` sends each attempt the way the hook's steps go: queued for the project's connection and sent with the host's credential (`POST /api/v1/runtime/runs/lifecycle`), before it exits. A control plane that doesn't read job lifecycle (`run.lifecycle` in `GET /api/v1/runtime/capabilities`) is sent none. What can't be queued or sent is said on stderr; what can't be sent stays queued for the hook's next send. These attempts are as trustworthy as the machine: the agent's host holds the same credential, as it does for the hook's steps (the outcome shows as reported by `nodrail job run`).

### From a `github-actions` job's workflow

The job that runs the agent (`run`) sends nothing and has no OIDC token. `nodrail apply` writes two reporting jobs around it, each with `id-token: write` and nothing else the job declares, which run only nodrail from npm (pinned, installed into a folder of its own, its registry signatures checked) and no secret:

- **`started`** runs first, under the job's filter. It checks the repository out (`contents: read`) to read `nodrail.yaml` and its lock, names the run as `nodrail job run` will (a job without fields names it by the GitHub run attempt, `job:<name>:github-<run id>-<attempt>`), sends the start with its deadline (`nodrail job report started <name>`: twice the workflow's `timeout-minutes` and 15 minutes more, since `run` can wait behind the run's last workflow before it begins, never past 48 hours), and tells the jobs after it the run, trigger, URL and environment. `run` waits for it, and runs unless it was skipped.
- **`finished`** runs after `run`, whatever its result (`if: always()`), with no checkout. It sends GitHub's result for `run` (`needs.run.result`: success, failure, cancelled or skipped), with the outcome and exit code `nodrail job run` reported in `run`'s outputs (`nodrail job report finished <name>`).

GitHub's result says only that the agent's job exited 0 (`success`) or not (`failure`), or was cancelled or skipped; it doesn't say why. The control plane takes it as the authority, since the agent can't write it, and the outcome `run` reported as a hint, kept only when it is valid and agrees (a hint that isn't valid, such as an exit code past ±1024, is dropped, never the result with it): `success` ends `succeeded` (with exit code 0, if one is given); `failure` ends `failed`, `timed_out`, `refused` or `not_started`, as the hint says, else `failed`; `cancelled` ends `stopped` or `timed_out`, else `stopped`; `skipped` ends `not_started`. An exit code is kept only with a hint that is. The run's page says which it was: GitHub's result, or the job's report agreeing with it. Each GitHub run attempt is one attempt (retries inside it are `run`'s own, shown in its log). "Re-run failed jobs" makes a GitHub run attempt that skips `started`, which succeeded before, and runs `run` and `finished`: that attempt has an end and no start.

**What this does and doesn't prove.** The agent can't mint an OIDC token, so it can't send an event, end its attempt before the end's job does, or speak for anything that trusts the repository's tokens. It can't report for another job, another run or another GitHub run attempt. But `run` is the agent's: code there runs as the runner's user, with `sudo`, so it can choose how the job itself ends: `success` (by ending `nodrail job run` with status 0, or rewriting what the job reports), and a failed attempt then shows `succeeded`; or `failure` with any hint that fits it. GitHub's result is only as honest as the job that ran the agent; what the agent changed is still in the job's log and its commits, which the GitHub link shows. For outcomes nobody in that job can bend, judge the work with checks that run elsewhere ([evidence](evidence.md)).

To set it up:

1. **Add a verifier** for the workflow, as for [evidence](evidence.md) (`POST /api/v1/verifiers`, admins only): the repository's numeric id, the exact workflow ref (`acme/app/.github/workflows/nodrail-job-fix-issue.yml@refs/heads/main`), `allowed_refs` and the environment.
2. **Let it send job runs**: `PATCH /api/v1/verifiers/{id}` with `{"accepts_runs": true}`. A verifier sends none until an admin says so.
3. **Set the repository variable `NODRAIL_WORKSPACE`** to the workspace's id (as for [PR outcomes](outcomes.md)): the token's audience names it, and the reporting jobs pass it on. Without it they send nothing and say why.

A workflow speaks only for its own job: a token from another job's workflow (`nodrail-job-a.yml` never speaks for `a-b`, nor the other way round), another repository, a ref or environment the verifier doesn't allow, or one already used for another body is refused. The same event sent again is kept once; an attempt's end, once kept, is final, and one from another GitHub run is refused.

A job workflow vouches for nothing else: evidence and PR outcomes refuse a token from any `.github/workflows/nodrail-job-*.yml`, and from any workflow an active verifier lets send job runs (`job-workflow`), whatever its other verifiers allow.

Reporting never changes the job: when the control plane can't be reached or refuses, it is said on stderr, after retrying a failure to reach it (each request on a 10-second clock), and the job, or the reporting job, ends as it would have. A workflow attempt that never reached the hook (`not_started`, for one) has no run in the runs list, as a run starts with its host's first report; Insights counts it.
