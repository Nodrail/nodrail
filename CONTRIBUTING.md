# Contributing to Nodrail

A small, reproducible workflow is the most useful starting point. Use synthetic data, describe the host events you expected and show what reached the receiver. Please keep transcripts, company recipes, credentials, capture folders and queues out of issues and PRs. [Report security issues privately](SECURITY.md).

## Change a recipe first

Keep field names, outcome values, business rules and measurements in YAML. When a new primitive is needed, show how two unrelated workflows can use it. Preserve support for single agents, delegated work and explicit script events.

## Verify the change

Use the [verification guide](docs/verification.md). For a behavioral change, include a regression test that fails on the previous code. Exercise invalid inputs, privacy boundaries, retry and recovery behavior where applicable. A receiver assertion should check the expected identities and counts. Keep network traffic on loopback and use fixtures for ordinary tests.

```sh
make versions
python3 -B scripts/test_version.py
go vet ./...
go test -race -coverprofile=coverage.out ./...
python3 scripts/coverage_gate.py coverage.out
PYTHONPATH="$PWD/sdk/python" python3 -B -m unittest discover -s sdk/python/tests
```

Open a pull request with a concise title, evidence, and any migration or privacy impact. Keep it current with main. Resolve review threads and let the required checks pass. The [release guide](docs/releases.md) describes version bumps, packages and verification.
