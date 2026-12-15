# Verify a release candidate

Run from the repository root. Use Go 1.26.12 or newer, Make, Python 3.9+, zip and shasum. Install Python build and twine in an isolated virtual environment before packaging the SDK.

```sh
go mod verify
go vet ./...
go test -count=1 ./...
go test -race ./...
make package
make package-python
(cd dist && shasum -a 256 -c SHA256SUMS && shasum -a 256 -c PYTHON-SHA256SUMS)
```

Install the wheel in a fresh virtual environment. Follow the [Python verification steps](../sdk/python/README.md#verify) to compare recorded results with known inputs.

## Inspect recovery

The inbox crash test kills a flush process while the state lock is held, restores inputs after a commit and checks unique event IDs. The endpoint test runs a delayed worker after configuration rotation. The following optional tests launch many local processes. Run them on a disposable machine.

```sh
go test ./tests -run 'TestHookInboxCrashBoundaries|TestOperationsA14Bounds'
NODRAIL_COMPLEXITY=1 go test -count=2 -run TestParallelPublication ./internal/engine
for n in 64 128 256; do
  NODRAIL_COMPLEXITY=1 NODRAIL_PRESSURE=$n go test -timeout 3m -count=1 -v -run '^TestComplexityMixedOutage$' ./tests || exit 1
done
```

Each workflow sends seven hook invocations and expects eight logs, three spans and one claim after the synthetic HTTP 503 outage. Verify pending counts, drops, distinct log IDs and measurements. These bursts measure one local machine. They do not predict your sustained throughput or eliminate redelivery after a lost response.
