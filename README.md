<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/nodrail-dark.svg">
  <img src="docs/media/nodrail.svg" alt="Nodrail" width="202">
</picture>

# See where your agents spend time and what actually passed.

[![Tests](https://github.com/Nodrail/nodrail/actions/workflows/check.yml/badge.svg?branch=main)](https://github.com/Nodrail/nodrail/actions/workflows/check.yml)
[![Quality](https://github.com/Nodrail/nodrail/actions/workflows/quality.yml/badge.svg?branch=main)](https://github.com/Nodrail/nodrail/actions/workflows/quality.yml)
[![CodeQL](https://github.com/Nodrail/nodrail/actions/workflows/codeql.yml/badge.svg?branch=main)](https://github.com/Nodrail/nodrail/actions/workflows/codeql.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/Nodrail/nodrail/badge)](https://scorecard.dev/viewer/?uri=github.com/Nodrail/nodrail)
[![License](https://img.shields.io/badge/license-Apache--2.0-176248)](LICENSE)

Your agent says **ready**. The first test fails. The second passes. How long did the retry take, who ran the check, and how often does this happen?

Nodrail turns agent hooks and script events into **OpenTelemetry traces, logs and metrics**. Define stages and outcomes in YAML. Compare one agent doing all the work with a team handing it off. Keep the data in your own backend.

[Quickstart](#see-a-trace-locally) · [Downloads](https://github.com/Nodrail/nodrail/releases) · [Python](sdk/python/README.md) · [Claude Code and Codex](docs/operator.md#enable-a-plugin) · [Contributing](CONTRIBUTING.md)

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/media/workflow.png">
  <img src="docs/media/workflow.gif" alt="Example trace with a failed test, a three-second implementation retry, a passing test and review. Switches between one engineer and a delegated team." width="100%">
</picture>

*An illustration of the [included sample](examples/stages/multi.jsonl). Five child attempts span 23 seconds of wall time. Both trace examples use synthetic data.*

## See a trace locally

With Go 1.26.12 or newer and Make, run the following in a terminal. The demo uses synthetic inputs and a loopback receiver. It requires no API key or model calls.

```sh
git clone https://github.com/Nodrail/nodrail.git
cd nodrail
make demo-stages
make demo
```

`make demo-stages` compares a single agent with a delegated team. Both workflows include a failed check, a second attempt and a review. `make demo` checks seven Codex hooks, eight logs and three spans.

## Install a preview build

Pick the matching executable or plugin package from [GitHub Releases](https://github.com/Nodrail/nodrail/releases). Use `darwin-arm64` for Apple silicon, `darwin-amd64` for Intel Macs, or the Linux build matching your worker. Check [digests and build provenance](docs/releases.md) before installation. Python needs the recorder plus the wheel.

## Time your first command

```sh
make build
export PATH="$PWD:$PATH"
mkdir -p example-work && cd example-work
nodrail init
nodrail validate
nodrail explain
```

The generated `nodrail.yaml` starts with one module.

```yaml
version: 1
project: workspace
modules: [execution]
```

With a local OTLP/HTTP collector running on port 4318, run

```sh
export NODRAIL_CONFIG="$PWD/nodrail.yaml"
export NODRAIL_OTLP_ENDPOINT=http://127.0.0.1:4318
nodrail exec -- printf 'hello\n'
nodrail flush
nodrail status
```

Check the receiver for a `nodrail.duration` sample in milliseconds. Delivery is asynchronous. A missing stop stays incomplete. An accepted POST can be redelivered if the acknowledgement is lost. For the limits of capture, see [operations](docs/operator.md).

## Choose your integration

| Goal | Start here |
| --- | --- |
| Observe Claude Code or Codex | [Package the plugins and register one per host](docs/operator.md#enable-a-plugin) |
| Define your own measurements | [Recipes, modules and types](docs/recipes.md) |
| Trace functions and subprocesses | [Python SDK and shell helper](sdk/python/README.md) |
| Separate a reported result from an independent check | [Stages and receipts](docs/stages.md) |
| Track denials, retries and resumes | [Dispatcher guide](docs/dispatchers.md) |
| Generate a structured output contract | [Structured results](docs/structured-output.md) |
| Check delivery and failure modes | [Verify the build](docs/verification.md) |

Use trusted recipes. Review exported names, keys and fields with `nodrail explain` before connecting real work. Nodrail observes the integrations you enable. Your team owns storage, retention and analysis. See [SECURITY.md](SECURITY.md) for data boundaries and reporting.
