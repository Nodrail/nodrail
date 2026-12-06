# Rules

This page is the reference for rule files: every field a rule can have, how resources and conditions match, and how files layer.

A rules file is a YAML list of `rule`, `list` and `macro` entries, plus `gate` and `budget` entries, which are described in [Runs, gates and budgets (preview)](runs.md). A `required_engine_version` entry says which engine level the file needs. Several files can be loaded in order, and later ones can change earlier ones.

> **Level 3 preview.** Gates and budgets use run history supplied by the integration and need engine 0.2.0 or later. The local quickstart uses level-2 rules and works with any public release.

```yaml
- required_engine_version: 1

- list: production_repositories
  items: [acme/payments, acme/infra]

- macro: large_amount
  condition:
    - { field: amount, op: gt, value: 1000 }

- rule: Never write production repositories
  desc: People change production themselves; agents never do.
  tool: github
  operation: issues.update
  resource: { kind: repository, list: production_repositories }
  effect: deny
  tags: [write]

- rule: Never refund large amounts
  tool: stripe
  operation: refunds.create
  resource: { kind: invoice, match: any }
  condition:
    - macro: large_amount
  effect: deny
```

## How a decision is made

A rule only allows or denies. Every matching rule counts, in any order, and deny beats allow. If no rule matches, the outcome is `none`, and whatever calls the engine must treat that as blocked. Nothing waits for a person: a denied call comes back to the agent with its reason, so it can change course or, for a [gate or budget](runs.md), meet what is missing and try again. Irreversible actions, such as deploying to production, merging to main or deleting data, are for people to do themselves; write rules that deny them to agents.

## Rule fields

| Field                   | Meaning                                                                                        |
| ----------------------- | ---------------------------------------------------------------------------------------------- |
| `rule`                  | Unique name                                                                                    |
| `effect`                | `allow` or `deny`                                                                              |
| `tool`, `operation`     | The action, such as `github` and `issues.update`                                               |
| `resource`              | `kind` plus one of the forms below                                                             |
| `command`               | Instead of `tool`, `operation` and `resource`. See [Commands and tools](commands-and-tools.md) |
| `condition`             | Conditions that must all hold                                                                  |
| `agent`, `installation` | Limit the rule to one agent, or one installation of it                                         |
| `expires`               | ISO time when the rule stops applying                                                          |
| `enabled`               | `false` switches the rule off                                                                  |
| `id`                    | Keeps the rule's identity if it is renamed                                                     |
| `title`                 | A display name, when two rules need to share one                                               |
| `desc`, `tags`          | For people reading the file                                                                    |

### Resources

| Form                                                  | Matches                                                        |
| ----------------------------------------------------- | -------------------------------------------------------------- |
| `{ kind: repository, match: any }`                    | Anything of that kind                                          |
| `{ kind: repository, match: exact, value: acme/app }` | That value only                                                |
| `{ kind: repository, match: prefix, value: acme/ }`   | Values starting with that text                                 |
| `{ kind: repository, list: names }`                   | One exact rule per list item. Add `match: prefix` for prefixes |

A prefix is literal text, so `acme/support` also matches `acme/support-extra`. End it with `/` when you mean a folder. File paths are in the machine's own form, so on Windows a folder is `C:\repo\src\`.

### Conditions

```yaml
- rule: Small refunds
  tool: stripe
  operation: refunds.create
  resource: { kind: invoice, match: any }
  condition:
    - { field: amount, op: lte, value: 1000 }
    - { field: currency, op: in, value: [USD, EUR] }
  effect: allow
```

Operators: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in` and `contains`. `contains` tests whether an array has a value. `field` can reach into objects with dots.

Where a field lives depends on how the call was described. With `nodrail.run()` or `check()` it is the `params` you pass. A tool wrapped by `guard()` in [`@nodrail/sdk`](https://github.com/Nodrail/nodrail/tree/main/packages/sdk), or an MCP tool, carries its arguments under `input`, so the condition above reads `{ field: input.amount, op: lte, value: 1000 }`. File calls carry `path` and `path_parts`; see [Commands and tools](commands-and-tools.md).

An entry can also be `{ macro: name }`, or `{ field: currency, op: in, list: name }`.

`{ field: path_parts, op: contains, list: name }` matches when the array holds any item of the list. It compiles to one rule per item, so a rule can use it once. It needs `required_engine_version: 2`:

```yaml
- required_engine_version: 2

- list: secret_places
  items: [.env, .ssh, .aws]

- rule: Never read secrets
  tool: files
  operation: file.read
  resource: { kind: file, match: any }
  condition:
    - { field: path_parts, op: contains, list: secret_places }
  effect: deny
```

Conditions compare what the caller declares. A parameter that is missing or of the wrong type never helps an allow rule, while deny rules still apply. So `"5"` can't pass a rule that wants a number under 1000.

### Ids

Decisions name the rule that won by its id: `matchedRuleId` in a result, and the reason Claude Code shows. Without an `id`, the id is made from the name: lowercased, with anything but letters, digits, `_` and `-` turned into `-`, so `Never force push` is `never-force-push`. One rule can compile to several, and those get a suffix:

- A `command: { prefix: … }` rule is two: the exact command keeps the id, and the command with arguments adds `-args` (`never-force-push-args`).
- A rule over a list, or a condition with `contains` and a list, adds a short hash of each item.

Set `id` when other things refer to the rule, such as dashboards, tests or a reviewer's notes, so renaming it keeps the same id. Gates and budgets take `id` the same way.

## Lists and macros

A list is reusable values. A macro is reusable conditions, and can use other macros. They can be defined after the rules that use them. An empty list used by a rule is an error, so a list can't quietly remove a deny.

## Layering files

Files load in the order given, and a folder loads its `.yaml` and `.yml` files by name. To change something from an earlier file, use `override` and say how each field changes:

```yaml fragment
- list: production_repositories
  items: [acme/billing]
  override: { items: append }

- rule: Never refund large amounts
  effect: allow
  override: { effect: replace }

- rule: Small refunds
  enabled: false
  override: { enabled: replace }
```

Lists, conditions and tags can be appended to. Everything else is replaced. Gates layer the same way; a budget's fields can only be replaced.

Unlike Falco, redefining a name without `override` is an error, so a later file can't silently weaken a rule.

Conditions are structured YAML rather than an expression language, which makes them simple to validate and leaves nothing to inject into. There is no general `or`: write two rules, or use `contains` with a list.

## Loop guards

An agent that is stuck often makes the same call again and again: the same command with the same arguments, or the same failing call. A loop guard notices and denies the repeat, with a reason that names it, so the agent changes course. Nothing waits for a person.

```yaml
- required_engine_version: 6
- rule: Run commands
  tool: shell
  operation: command.run
  resource: { kind: command, match: any }
  effect: allow
- guard: Same call again and again
  id: no-repeats
  repeats: 5 # allows 5 identical calls in a row, denies the 6th
  tool: shell # optional; with operation, as rules match
  step_agent: dev # optional
  then: stop_run # optional; default deny
- guard: Failing call breaker
  id: breaker
  failures: 3 # after 3 identical failures in a row, the next identical call is denied
```

- Set exactly one of `repeats` or `failures`, a whole number from 2 to 100. `id`, `title`, `desc` and `enabled` work as they do for rules, and a later file changes a guard with `override` (replace only).
- **Identical** means the same call as Nodrail describes it: the same tool, operation, resource and parameters (for a shell call, the command and whether it runs in the background). Wording the host adds around the call does not count, such as the `description` and `timeout` Claude Code puts on each Bash call, so an agent that rewords a repeated `git status` is still caught. The call is compared by its SHA-256 digest (`input_sha256` in the run ledger); the input itself is never kept or sent.
- **In a row** means one agent's consecutive calls: a subagent's within its step, or `main` outside steps. Other agents' calls neither count nor break a streak. Denied attempts count too, so repeating a denied call keeps it denied.
- **`failures`** counts calls the host said failed: Claude Code's `PostToolUseFailure`, Copilot's `postToolUse` with a failed `resultType`. A success, or any other call by the same agent, closes the breaker. `nodrail apply` installs the outcome hooks whenever a policy has a `failures` guard, even without budgets. Codex has no failure event and its `PostToolUse` doesn't say whether a call failed, so no outcome is recorded there: a `failures` guard never trips on Codex, and never closes either. A `repeats` guard works on every host.
- `tool`, `operation` and `step_agent` narrow what a guard watches. Without them it watches every call.
- `then: stop_run` also [stops the run](runs.md#stopping-a-run): every later call in it is denied until a person resumes it. Without it, only the repeat is denied.

The reason names the repeat and what to do instead:

```text
Nodrail: guard no-repeats: shell ran with the same input 5 times in a row (limit 5). Change the approach or the input, then retry.
```

A guard with `then: stop_run` doesn't tell the agent to retry, since every call in the run is denied from then on. The call that trips it is told the run is stopped, and later calls get the stopped-run reason, which carries what the guard found:

```text
Nodrail: guard no-repeats: shell ran with the same input 5 times in a row (limit 5), so the run is stopped. A person can resume it in the console or with nodrail resume.
Nodrail: run acme/app/feature/login was stopped (guard): guard no-repeats: shell ran with the same input 5 times in a row (limit 5). A person can resume it in the console or with nodrail resume.
```

A guard only ever denies: it never allows what the rules didn't. It is judged with the run's history, under the run's lock, like gates and budgets, so two calls at once can't both slip past it. In watch mode a guard's deny is reported as `would_deny` and never stops a run.

Where a call is decided, its guards are judged:

- **By the hook** (local rules, or a connected folder that decides on the host): against the run ledger, as above.
- **By the control plane** (the marketplace plugin's client hook, or an SDK `authorize` call in a run): against the run's history there, when the call is submitted and again at its permit. Identical there means the same tool, operation, resource and parameters (the call's descriptor digest), from the same agent. A `failures` guard counts the outcomes the client reported for earlier identical calls. A `then: stop_run` guard stops the run in the control plane, and the denial reads `guard` in Activity. A call submitted without a run has no history, so no guard holds it.

Loop guards need engine level 6. A file that uses them compiles to document version 5, which older engines refuse instead of ignoring. A file that doesn't compiles exactly as before. The shared conformance cases are in [`tests/fixtures/conformance-guards.json`](../tests/fixtures/conformance-guards.json).

## Run limits and path locks

Several agents can work in one repository at once, each in its own run (a branch, or a session on the default branch). Two entries, at engine level 6, coordinate them through the control plane:

```yaml
- required_engine_version: 6

- contracts:
    keys: # declared once, usually in nodrail.yaml: see runs.md#keys
      issue:
        from: [env:NODRAIL_ISSUE, "branch:([A-Z][A-Z0-9]+-\\d+)"]

- run_limit: Two runs at a time
  id: two-runs
  max_active_runs: 2
  across: project # project | environment | key.<name>
  mode: deny # deny (the default) | warn

- run_limit: One session per issue
  id: solo
  max_active_runs: 1
  across: key.issue
  require_key: false # true: a run with no value for the key is refused too

- path_lock: Migrations one run at a time
  id: migrations
  exclusive_paths: ["apps/web/src/server/db/migrations/**"]
```

- **`run_limit`** allows at most `max_active_runs` (1 to 1000) runs to be active at once in the enrolled project (`across: project`, the default) or in the whole environment. An installation enrolled for the whole environment, with no project, counts in the environment either way. A run takes a slot at its session's start or its first call, and keeps it while any of its sessions is active: each heartbeat (the session's start, each prompt, notice, stop and call) renews a 10-minute lease. The slot is given back when the run's last session ends, or when the lease runs out, and the run takes the same slot back when it resumes. A call of a run that finds the limit full is denied with `Nodrail: run limit <id>: <active> of <max> runs are active in <project|environment>. Wait for one to finish or end an idle session, then retry.` Nothing waits: the agent changes course, and retrying works once a run ends. A refused run does no work, so it isn't listed among the active runs. A limit published while runs are already at work counts them from its first check: a new run is refused while they fill it, and of those runs the first ones to have started go on, up to the limit, while the others are refused until one ends. Every call must name its run: one without a session id or a working folder (or whose git doesn't answer) is denied while the policy has a run limit.
- **`across: key.<name>`** counts sessions, not runs: at most `max_active_runs` live sessions may work on one value of a [declared key](runs.md#keys) at once, whatever their branch, so a second session on the same branch is refused too, while a limit across a project or environment would let it share its run's slot. The key must be declared (`keys:` in nodrail.yaml, or a rule file's `contracts` entry): a limit across an undeclared key doesn't compile. In the control plane it counts the environment's live sessions on that value (each heartbeat renews the session's 10-minute lease, as above); the first ones to have come go on, and a session already among them is always let in again. A call of another session is denied with `Nodrail: run limit <id>: <name> <value> already has <active> of <max> live session(s): run <key> was last active <n> min ago. Stop that run in the console or end its session; else its lease runs out <n> min from now if it stays quiet. Then retry.` Without a control plane the reason says `Stop that run (nodrail stop <key> --reason <why>)` instead, when the run has a name to show. The run named is the oldest live session's, shown as runs are shown to others (below). Stopping that run (`nodrail stop`, or in the console) frees the value at once, and so does its session's end. A run with no value for the key isn't counted by the limit; with `require_key: true` its calls are denied until it has one, from a source the key declares. The control plane only sees keys declared `share: cloud`: in a connected project, a limit across a key kept local finds no value, so declare the key `share: cloud` there.

- **`group_by`** partitions a limit by a team-defined brief field. Set `group_by: { brief: customer_ref, missing: deny }` to use `customer_ref`, and choose `deny` or `skip` for dispatches without a value. At least one agent's brief must declare the field as a reported (`report: true`), unclassified scalar: a typo, or a field no brief declares so, doesn't compile. A dispatch to an agent whose brief doesn't declare the field, or that has no declared brief, counts as missing: `skip` lets it go uncounted, `deny` refuses it. Another agent's brief may use the same name for a classified or unreported field of its own: with `skip` it counts as not declaring the field, and with `deny` it doesn't compile, since its dispatches could never be counted. The hook knows a dispatch only by its tool's name: `Agent` and `Task` (Claude Code), `spawn_agent` and `collaborationspawn_agent` (Codex). A subagent started any other way, such as through an MCP tool or a script, isn't a dispatch to a grouped limit, locally or in the control plane. Local Claude Code supports `across: project` for synchronous `Agent` or `Task` calls sharing a Git clone; any other call is never counted or refused by a grouped limit. Each dispatch needs a stable tool call ID. Background dispatches, folders outside Git, other hosts, and environment-wide counting are unsupported by the local runtime. The control plane can't count dispatches by brief field yet: in a connected project it denies each dispatch the hook recognises under a grouped limit, or warns of it in `mode: warn`, and leaves every other call alone. Unsupported dispatches are denied, or reported as uncounted in `mode: warn`. `plan` and `apply` refuse a grouped limit that would deny every dispatch: one in a connected project, across the environment, or for a host other than Claude Code. Use `mode: warn` there until it can be counted.

  A dispatch counts from its `PreToolUse` until its matching `PostToolUse` or `PostToolUseFailure`. A synchronous dispatch never outlives the turn that made it, so the parent session's `Stop` or `SessionEnd` gives back whatever it still holds: a dispatch the person rejected at the permission prompt, one another hook denied, or one the turn was interrupted during. A `Stop` that carries `agent_id` is a subagent's, and gives back nothing. A dispatch the person moves to the background while it runs outlives its turn, so it loses its slot at that turn's `Stop` and runs on uncounted. A session resumed in a new process gives back what its earlier process held. Each sign of life of the session (its calls and its subagents' calls, prompts, notices) renews its dispatches, at most once a minute, and as a last resort they expire an hour after the session's last one, so a crashed session frees its slots without anyone's help. A live dispatch can also be silent for over an hour, and then loses its slot while it still works: a permission prompt left waiting, a long MCP call, a shell command whose timeout was raised past an hour, or a laptop asleep. A refusal names the oldest holder by a short session ref. `nodrail dispatch list` shows the leases held in the clone, and once you have checked that a session ended, `nodrail dispatch release <ref> --confirm-ended` frees its dispatches at once. This limit covers the intercepted tool call's lifetime. Direct filesystem access remains outside hook enforcement.

  The limit is cooperative: the brief value it groups by is written by the agent that dispatches, in its prompt. Nodrail checks that the value follows the brief's contract, not that it is true, so an agent that writes a different customer gets a different slot. Use it to keep well-behaved agents from colliding, not to contain an adversarial one.

- **`mode: warn`** turns a run limit into a warning: a call that would be refused goes ahead, and the hook writes the same reason, starting `Nodrail: warning:` and ending `This call goes ahead: the limit only warns.`, to its error output (and, at a session's start, into the session's context). A run let in by a warning takes no slot of a limit across a project or environment, so it is warned on each call while the limit stays full; per key value it is a live session, and counts. Use it to see how a limit would hold before it denies anything.
- **`path_lock`** lets only one active run change the files its `exclusive_paths` globs match, in one repository: the enrolled project's, or for an installation enrolled for the whole environment, the repository the change is in. The globs are repository-relative, with `*`, `?`, `[...]`, braces and `**` for any depth, matched by the hook on the machine. The first run whose allowed Edit, Write, MultiEdit, NotebookEdit or `apply_patch` touches a matching path takes the lock, and holds it while it is active; another run's change to those files is denied with `Nodrail: path lock <id> is held by run <key>. Work on other files until that run ends, then retry.` A path lock is checked after the rules, gates and budgets: a call they deny is denied for their reason, and takes no lock and records no touch. A run holds a lock, and counts a touch, only for a change it made or is still about to make: the hook tells them before the host runs the change, and takes them back if the change never happens: when the host reports the call failed (PostToolUseFailure), when the hook itself denies it, and at the end of the turn (Stop or SessionEnd) for a call the host never ran, such as one Claude Code's own permissions refused. A lock the run already held for an earlier change stays held.

Only lock ids, run keys, and sha256 digests of session ids, of repository-relative paths and of the repository (its origin's host/owner/name, or its git folder when it has no remote) go to the control plane, never a path, a remote or a file's content. A run is named to others (the holder of a lock, the Live view) by its key only when the key names a branch or a run set with `NODRAIL_RUN`; a run on the default branch, whose key is made of the session id, is named by its digest. The control plane also counts which active runs changed the same files of the same repository, by digest, and the console's Activity → Live view shows the active runs, which ones conflict, and a suggested merge order: fewest overlaps first, then the oldest.

A session is idle when it has gone without a tool call for longer than its environment's idle threshold, and spends nothing meanwhile: with agent usage telemetry on ([telemetry](../../cli/docs/telemetry.md)), a session whose measured usage shows new tokens since its last tool call (an `api_request` event, or a delta counter) is still working, not idle. Nothing has to report it: the Live view, `GET /api/v1/runs/active` and run summaries work it out from the time of the last tool call whenever they are read, and the next tool call ends it. The threshold is 5 minutes unless changed with `PATCH /api/v1/environments/{slug}` (`idleAfterSeconds`, 60 to 540, scope `workspace:settings`); there is no console or CLI setting for it yet. A session with no heartbeat at all for 10 minutes is no longer active: its lease ran out, and its run's slot is free. That is why the threshold stays under 10 minutes: a session that ends a turn and then goes quiet sends no more heartbeats, so it reads idle from the threshold until its lease runs out.

Both entries count runs on every machine, so only a project connected to a control plane (`connect.decide: cloud`) enforces them. Without one, the hook denies every call a run limit covers and every change a path lock covers with `run limits and path locks are enforced only on a control-plane-managed connection`, and `nodrail plan` refuses to activate them. Two kinds work without one:

- **A limit across a key** is kept on the machine, for any declared key, shared or not. Each session's lease on a value is a file under the repository's Nodrail folder, `.git/nodrail/leases/key-<first 16 hex of the sha256 of name=value>.json` (never committed, shared by every worktree of the clone; the value never names a file), holding each live session's hash, its run key, when it was last seen and when its lease ends. Each sign of life renews it: every call, and, since `nodrail apply` then also hooks the policy to `SessionStart`, `UserPromptSubmit`, `Notification`, `Stop` and `SessionEnd`, each prompt, notice and stop. It is changed under a lock file and written whole (a temporary file, then a rename). A lease not renewed for 10 minutes (the control plane's lease) is taken over, and one that would still hold for more than two leases (written by a clock far ahead, or read after this one went back) holds nothing, so no clock keeps a value held for good. A session's end gives its leases back at once, so does a session whose run now has another value (or none) for the one it left, and a run stopped with `nodrail stop` lets go of its values. The count is this clone's sessions only: another machine, or another clone, isn't seen. On Codex, which runs no hook as a session ends, a lease runs out on its own.
- **A limit with `mode: warn`** across a project or environment denies nothing: each call it covers is told `Nodrail: warning: run limit <id> isn't counted here: ...` on the hook's error output.

Ids share one namespace with rules, gates, budgets and loop guards. A file with either entry compiles to a version 5 document, which engines before level 6 refuse; an engine that doesn't know `across: key.<name>`, `keys` or `mode` refuses the document too.

## Telemetry budgets

A telemetry budget, at engine level 6, limits what the agents' own usage telemetry measured: the provider's cost, in US cents, or tokens by type and model. Claude Code sends that telemetry once `nodrail apply` turns it on for a connected project ([agent usage telemetry](../../cli/docs/telemetry.md)). It is the only kind of budget in US dollars: a budget on what agents report about their own spend stays limited as described in [budgets](runs.md#budgets).

```yaml
- required_engine_version: 6
- budget: Run spend
  id: run-spend
  spend: { source: telemetry } # USD, in cents
  unit: usd_cents
  limit: 2000
  per: run
  across: run # run | environment | person
  models:
    - { model: "claude-opus-*", deny_subagents_at_percent: 50 }
- budget: Opus output per person per day
  id: opus-output
  tokens: { source: telemetry, types: [output], model: "claude-opus-*" }
  limit: 2000000
  per: day
  timezone: Europe/Madrid
  across: person
```

- `spend` counts the measured cost in `usd_cents`; `tokens` counts the measured tokens of `types` (`input`, `output`, `cacheRead`, `cacheCreation`; all four by default). Either can be narrowed to one `model`, a name or a glob with `*`.
- `per` is `run` or `day` (with its IANA `timezone`); telemetry knows no steps, so `per: step` is refused. `across` is `run`, `environment` or `person`.
- Once a budget is used up, every further call it covers is denied: `Nodrail: budget run-spend used $20.13 of $20.00 this run (measured by telemetry, about a minute behind). Further work in this run is denied.` Telemetry arrives about a minute after the requests it measures, so a budget stops further work; it can't cap the request that crosses it. Its label is **Measured spend · stops further work**.
- A `models` lever denies starting a subagent whose declared model matches `model` once the budget has used `deny_subagents_at_percent` of its limit: `Nodrail: budget run-spend is past 50 %: subagents on claude-opus-* are denied; start it on another model.` The main agent and subagents already running go on until the budget is used up.

Only the control plane counts measured usage, so a hook enforces telemetry budgets only on a project connected to one (`connect.decide: cloud`). Without one, the hook denies every call they cover and `nodrail plan` refuses to activate them. A file with a telemetry budget compiles to a version 5 document, whose `limits` hold it with source `telemetry`. How the hook asks where they stand, and what it sends: [telemetry budgets](../../cli/docs/budgets.md#telemetry-budgets).

## Limits

500 compiled rules, 20 conditions per rule, 1 MB per file. YAML aliases are limited, and duplicate keys are errors. Gates and budgets have [their own limits (preview)](runs.md#limits).

Files declare the engine level they need with `required_engine_version`. A file that needs a newer engine is refused. Level 1 is the base format, level 2 adds `contains` with a list, and level 3 adds gates and budgets and describes starting a subagent as an `agent` resource. Levels 4 and 5 add declared contracts, numeric budgets and evidence ([contracts](contracts.md)). Level 6 adds [loop guards](#loop-guards), up to 50 per policy, [run limits and path locks](#run-limits-and-path-locks), up to 20 of each, and [telemetry budgets](#telemetry-budgets). See [Versions (preview)](runs.md#versions) for how this relates to the compiled document's version.
