# Nodrail: the open control plane for AI coding agents

Nodrail is the open control plane for AI coding agents. A team declares its agents, skills, connections, data and rules in one `nodrail.yaml`: its own receipt shapes, keys, limits, gates, checks and saved queries, with no built-in meanings. `nodrail plan` shows what that changes on Claude Code, Codex and GitHub Copilot (preview), and `nodrail apply` sets it up the same way on every machine, locked in `nodrail.lock.yaml`. Nodrail then enforces it on each action and shows every run, on your own server or in Nodrail Cloud.

Underneath is an open rules engine and a hook that allows or denies each action on the machine, before it runs. This is the source repository for all of it: the server and console, the `nodrail` CLI, the `@nodrail/sdk` for building on Nodrail from your own code, and the Claude Code and Codex plugins. Development, issues, pull requests, CI and releases live here.

[![CI](https://github.com/Nodrail/nodrail/actions/workflows/ci.yml/badge.svg)](https://github.com/Nodrail/nodrail/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/Nodrail/nodrail/badge)](https://scorecard.dev/viewer/?uri=github.com/Nodrail/nodrail)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/16692/badge)](https://www.bestpractices.dev/projects/16692)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

## What it does

You name the data and the rules; Nodrail is the engine that enforces them and the adapters that connect your hosts and tools. Nothing waits for a person: when something isn't allowed yet, the agent is told why, changes course and retries.

- **Declare your own data.** Receipt and brief shapes with your own fields and values, keys such as a ticket read from the branch, an environment variable or a brief, and checks whose results your own contract maps. Each declared field says whether it may leave the machine (`share: cloud`), and no undeclared receipt or brief field leaves it.
- **Gates, limits and budgets on that data.** A gate opens only on a valid, current receipt or check result that matches your `where`. A run limit counts sessions per value of any key, or subagent dispatches per brief field (Claude Code only; on Codex such a limit can only warn). Budgets count calls or sum a field of their input or result, per step or run. Loop guards deny the same call made again and again and can stop the run, and a person stops or resumes any run in the console or with `nodrail stop` and `nodrail resume`.
- **One setup for every host.** Agents, skills, MCP connections and the hook that enforces the rules go to Claude Code, Codex and Copilot (preview) from the same file, and `nodrail import` brings an existing setup in.
- **Every run, read your way.** Each run shows its steps, receipts, decisions and measured cost: for Claude Code, `nodrail apply` asks once before it turns on the agent's own usage telemetry, and prompts, responses and tool content stay off. Saved queries group steps by any field or key, the same on the machine, in the console and over MCP (`nodrail mcp`); a scorecard is one of them.
- **Work that starts on its own (preview).** Jobs say what starts an agent (a GitHub event, a schedule, a person), with what brief, where it runs (this machine, a GitHub Actions workflow `nodrail apply` writes, or your own launcher) and for how long. Nodrail schedules no compute and waits for nobody: the hook holds each job's agent to your rules, each attempt's outcome reaches your control plane, and signed webhooks tell your systems. A learnings job, for one, proposes a change to a Skill from your runs as a pull request people review.
- **Parallel agents and real spend.** Path locks let one run at a time change matching files, and the console's Live view shows overlaps and a merge order; only sha256 digests of paths leave the machine. Telemetry budgets limit measured spend or tokens. A GitHub Actions job reports which merged pull requests survive, as counts only, for cost per surviving PR.

[Recipes](packages/cli/docs/recipes.md) show common team needs as configuration: grouping runs by a ticket, one session per ticket, a scorecard, opt-in sharing of reasons, gates backed by evidence or by your own receipt fields, and [learnings](packages/cli/docs/learnings.md), a job that improves a Skill from your runs.

Run limits per key or brief field keep their leases on the machine; connected to a control plane they count across machines. Run limits across a whole project or environment, path locks and telemetry budgets need a connected project: without one, the hook denies what they cover and `nodrail plan` refuses to activate them.

## Set up a project

Install the CLI with Node.js 22 or later, copy the example team and set it up on Claude Code.

```sh
npm install -g @nodrail/cli
nodrail example support-desk ./desk
nodrail plan ./desk --runtime claude-code    # what apply would set up, starting nothing
nodrail apply ./desk --runtime claude-code   # set it up, after showing the plan
```

Read the [CLI README](packages/cli/README.md) for `nodrail.yaml`, the catalog and the lock.

## Try a rules file

Install the engine with Node.js 22 or later.

```sh
npm install -g @nodrail/sdk
```

In an empty directory, save this as `rules.yaml`.

```yaml
- required_engine_version: 2
- rule: Inspect the working tree
  command: git status
  effect: allow
- rule: Protect untracked files
  command: git clean -fd
  effect: deny
```

```sh
nodrail-policy validate rules.yaml
nodrail-policy eval rules.yaml --command "git status"
nodrail-policy eval rules.yaml --command "git clean -fd"
```

The two evaluations print `allow` and `deny`. Both commands inside the quotes are input to the evaluator. Neither runs. Read `outcome` to inspect a decision. For a script that uses an exit code to gate a command, use `nodrail-policy check`.

## Use the same policy in your harness

The Claude Code local hook reads your rules before covered tools run. You can also compile the file in your own harness, map proposed calls to action descriptors and invoke the tool only after a matching allow. Portability depends on the actions and facts the integration supplies.

- [Connect the local Claude Code hook](packages/sdk/docs/getting-started.md).
- [Embed the evaluator](packages/sdk/docs/library.md) or use the [published test cases](packages/sdk/tests/fixtures/conformance-v1.json) when building a compatible evaluator.
- [Check integration coverage](https://nodrail.com/integrations), including the Codex plugin.

## GitHub merge check (pilot)

We used the engine in a local adapter to evaluate QA evidence for a pull request. The adapter matched the receipt to the revision under review and posted a status to that commit. GitHub required the status on the pilot branch. A formatting-only push needed a fresh receipt before the PR was eligible to merge again. [Read the pilot case study](https://nodrail.com/guides/github-merge-check-ai-agent-qa) · [Inspect PR #11](https://github.com/Nodrail/agent-plugins/pull/11).

## Packages

| Package                                            | Its role                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`@nodrail/cli`](packages/cli)                     | The `nodrail` command. Plans and applies `nodrail.yaml` on Claude Code, Codex and Copilot (preview), imports an existing setup, runs declared checks, queries runs on the machine or in your control plane, stops and resumes runs, sends PR outcomes from CI and serves your workspace to MCP clients (`nodrail mcp`).              |
| [`@nodrail/sdk`](packages/sdk)                     | Build on or embed Nodrail from your own code: the engine that compiles and enforces declared shapes, keys, gates, limits and budgets, the hook the hosts run, guards for your own agents' tools (Vercel AI SDK, LangChain, OpenAI Agents, MCP) against your control plane, and `nodrail-policy` to test rules in CI with no account. |
| [`@nodrail/agent-plugins`](packages/agent-plugins) | Connect Claude Code and Codex to your control plane without a repository setup, through the [generated marketplace](https://github.com/Nodrail/agent-plugins).                                                                                                                                                                       |

## Connect a team workspace

The control plane is the open Nodrail server, self-hosted or Nodrail Cloud. It keeps the published policy, runs, receipts, decisions, shared budgets and evidence, the agents' measured usage, run stops, active sessions and PR outcomes. Run the server and console yourself with Docker Compose or Kubernetes.

In the directory with your connected `nodrail.yaml`, log in to your control plane
and apply the project. Replace the Cloud URL below with your server’s origin
if you self-host.

```sh
nodrail login --url https://app.nodrail.com
nodrail apply
```

Apply publishes the project's locked policy, registers its agents and enrolls
this machine for the declared workspace and environment.

## SDK and CI integrations

Create a Nodrail credential in **Agents → Connect an agent**. Configure it as an environment secret on the server or CI runner where the tools run. Pass the guarded tools to your agent.

```ts
import { guard } from "@nodrail/sdk";

const agent = createAgent({ model, tools: guard(tools) });
```

This excerpt assumes your framework already supplies `createAgent`, `model` and `tools`. Read the [client quickstart](packages/sdk/README.md) for installation, credentials and supported tool shapes. For an existing coding agent, see the [Claude Code and Codex plugins](https://github.com/Nodrail/agent-plugins).

## Self-host the server

The [self-hosting guide](https://nodrail.com/docs/self-hosting) covers
installation, upgrades and verification of released images. To build the server
and migration images locally from a checkout, run these from the repository root.

```sh
docker build -f apps/web/Dockerfile -t nodrail-local/server:dev .
docker build -f apps/web/Dockerfile --target server-migrate -t nodrail-local/server-migrate:dev .
```

Use [the Compose template](apps/web/deploy/.env.example) with
`NODRAIL_REGISTRY=nodrail-local` and `NODRAIL_VERSION=dev`, or see the
[Helm chart](apps/web/deploy/helm/nodrail/README.md) for Kubernetes.

For Compose, after the migration service completes, choose and securely save
a password of 12 to 256 characters. Replace the example email with yours and
enter the password at the hidden prompt.

```sh
printf 'First account password: ' >&2
IFS= read -rs NODRAIL_BOOTSTRAP_PASSWORD
printf '\n' >&2
printf '%s' "$NODRAIL_BOOTSTRAP_PASSWORD" |
  docker compose run --rm -T --entrypoint pnpm migrate admin:create --email you@example.com
unset NODRAIL_BOOTSTRAP_PASSWORD
```

Open `APP_ORIGIN`, sign in and create a workspace. Follow the
[first protected call walkthrough](https://nodrail.com/docs/self-hosting#make-a-protected-call)
to connect a repository and verify an allow and a deny. Set `SMTP_URL` and
`NOTIFICATIONS_FROM` to enable sign-in links, verified signup and password
reset email.

Upgrades run their migrations in the migration image before the server starts; back up the database first. The server takes agent usage telemetry at `POST /api/v1/otlp/v1/metrics` and `POST /api/v1/otlp/v1/logs` (next to `/api/v1/otlp/v1/traces`), up to 512 KiB per export: let your reverse proxy pass bodies that large on those paths. Keep the scheduler running (the Compose `scheduler` service, or the Helm chart's CronJob): besides delivery and retention, it ends sessions whose lease ran out, gives back their run slots and records idle sessions. No new setting is needed. See the [Helm chart](apps/web/deploy/helm/nodrail/README.md#agent-telemetry-runs-and-the-scheduler) for details.

## Enforcement and failure behavior

The engine returns a decision. The harness controls execution. Code with a direct route to a tool can bypass the check. The client blocks a wrapped call when authorization fails or times out. Each plugin documents the behavior of its runtime when the hook itself cannot start. [Security model](packages/sdk/docs/security-model.md).

## Status

Developer preview. The API may change before 1.0, following semantic versioning
and the [changelogs](packages/sdk/CHANGELOG.md).

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md). Please report vulnerabilities privately,
as [SECURITY.md](SECURITY.md) describes.

## License

[Apache-2.0](LICENSE)
