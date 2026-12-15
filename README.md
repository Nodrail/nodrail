# Nodrail

Observe one agent, a team of agents or a scripted workflow. Nodrail correlates runs, stages, tool calls and declared outcomes on the machine doing the work. It exports OpenTelemetry logs, spans and metrics to your OTLP/HTTP receiver.

**Preview** · macOS and Linux · arm64 and amd64 · Apache-2.0

## See a trace locally

With Go 1.26.12 or newer and Make, run the following from the repository root. The demo uses synthetic inputs and a loopback receiver. It requires no API key or model calls.

```sh
make demo
make demo-stages
```

The first demo checks seven hooks, eight logs and three spans. The second compares the same change made by a single agent and a delegated workflow. Both include a failed check, a second attempt and a review.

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
