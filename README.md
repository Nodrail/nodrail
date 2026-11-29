# Nodrail: the open control plane for AI coding agents

Nodrail runs your AI coding agents the way a control plane runs infrastructure. One `nodrail.yaml` in your repository declares the agents, their skills, the tools they connect to and the rules they work under, locked in `nodrail.lock.yaml`. `nodrail plan` shows what would change on each agent host (Claude Code, Codex, GitHub Copilot) and `nodrail apply` sets it up, the same way on every machine. Your Nodrail server, self-hosted or Nodrail Cloud, then holds the team's policy and shows each run: what every agent did, the decisions on its actions and the steps it reported. It also shows what the agents' work really cost, stops stuck loops, coordinates agents working in parallel, limits measured spend and tells which pull requests survive.

Every action goes through an open engine that allows or denies it before it runs, on the machine itself. This is the source repository for all of it: the server and console, the `nodrail` CLI, the `@nodrail/sdk` for your own agents and the Claude Code and Codex plugins. Development, issues, pull requests, CI and releases live here.

[![CI](https://github.com/Nodrail/nodrail/actions/workflows/ci.yml/badge.svg)](https://github.com/Nodrail/nodrail/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/Nodrail/nodrail/badge)](https://scorecard.dev/viewer/?uri=github.com/Nodrail/nodrail)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/16692/badge)](https://www.bestpractices.dev/projects/16692)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

## What it does

A rule allows or denies; nothing waits for a person. When something is not allowed yet, the agent is told why, changes course and retries.

- **Rules before every action.** Shell commands, file changes, web requests, MCP tools and starting a subagent are allowed or denied by reviewable YAML rules, with gates (deny until QA or review passed on the current change), budgets and evidence from CI.
- **Measured cost.** For Claude Code, `nodrail apply` asks once, then turns on the agent's own usage telemetry (cost and tokens per request, by model and by main agent or subagent) in your own Claude Code settings and sends it to your control plane. Prompts, responses and tool content stay off. Each run shows what it cost, measured, next to anything an agent reported about itself.
- **Stuck loops and a kill switch.** A loop guard denies the same call made again and again, or a call that keeps failing, and can stop the run. A person stops or resumes a run in the console or with `nodrail stop` and `nodrail resume`; a stopped run's calls are all denied.
- **Parallel agents.** `max_active_runs` caps how many runs work at once in a project or environment, and `exclusive_paths` lets only one active run change matching files. The console's Live view shows the active runs, idle sessions, which runs changed the same files and a merge order. Only sha256 digests of paths leave the machine.
- **Budgets on real spend.** A telemetry budget limits measured spend (US cents) or tokens per run or per day, for a run, the environment or a person, and denies further work once it is used up. A model lever denies starting subagents on an expensive model past a share of the budget.
- **Cost per merged PR that survives.** A GitHub Actions job (`nodrail outcome submit`) computes with git whether each merged PR was merged unmodified, reverted or soon rewritten, and sends only those counts. Insights shows cost per merged and per surviving PR by agent, person, repository and model.
- **One console.** The Overview shows spend today, cost per surviving PR, and the active, stuck and stopped runs. Each run has one page with its timeline, cost by model, budgets, loop guards, stop, live sessions, overlaps and PR. `nodrail mcp` gives an MCP client the same reads, and never stops, resumes or pauses anything.

Run limits, path locks and telemetry budgets count work across machines, so they need a project connected to a control plane. Without one, the hook denies what they cover and `nodrail plan` refuses to activate them.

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

| Package                                            | When to use it                                                                                                                                                                                                                                                                                                                                |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@nodrail/cli`](packages/cli)                     | Declare agents and rules in `nodrail.yaml`, then plan and apply them on Claude Code, Codex and Copilot. Also stops and resumes local runs (`nodrail stop`, `nodrail resume`), sends PR outcomes from CI (`nodrail outcome submit`), reads your workspace from the terminal, and serves those reads to MCP clients (`nodrail mcp`).            |
| [`@nodrail/sdk`](packages/sdk)                     | Compile and evaluate rules locally, including loop guards, run limits, path locks and telemetry budgets (engine level 6). Test them in CI or decide calls in your own harness, no account required. Check wrapped tools against the policy in your Nodrail control plane, self-hosted or Nodrail Cloud. Decode OTLP traces, metrics and logs. |
| [`@nodrail/agent-plugins`](packages/agent-plugins) | Build the plugins distributed through the [generated marketplace](https://github.com/Nodrail/agent-plugins).                                                                                                                                                                                                                                  |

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
