.PHONY: bump versions package-python build test vet race package e2e-offline e2e-codex demo demo-stages e2e-stages e2e-pressure e2e-delivery e2e-schema

build:
	CGO_ENABLED=0 go build -buildvcs=false -trimpath -o nodrail ./cmd/nodrail

test:
	go test ./...

vet:
	go vet ./...

race:
	go test -race ./...

package:
	sh scripts/package.sh

package-python:
	sh scripts/package-python.sh

versions:
	python3 scripts/version.py

PRODUCT ?= engine
PART ?= patch
bump:
	python3 scripts/version.py "$(PRODUCT)" "$(PART)"

e2e-offline:
	go test -count=1 -v ./tests/...

e2e-schema:
	go test -count=1 -v ./tests -run '^TestSchema'

demo:
	go test -count=1 -v ./tests -run "^TestLocalDemo$$"

e2e-codex:
	NODRAIL_TEST_CODEX_LIVE=1 go test -count=1 -v -timeout=5m ./tests -run "^TestLiveCodex$$"

demo-stages:
	go test -count=1 -v ./tests -run "^TestStageRecipe$$"

e2e-stages:
	go test -count=1 -v ./tests -run '^TestTerminalReceiptIntegrity|^TestInstrumentCommands|^TestStage|^TestPackagedPluginCommandsAreNeutral$$/stages'
	go test -count=1 -v ./internal/engine -run '^Test(IncompleteStageExpiryAndEviction|StageQueuePressure)$$'

e2e-pressure:
	NODRAIL_COMPLEXITY=1 go test -timeout 3m -count=1 -v ./tests -run '^TestComplexity(StageWriters|MixedOutage)$$'

e2e-delivery:
	go test -count=1 -v ./tests ./internal/engine -run '^TestDelivery'
	python3 -B examples/delivery/exercise.py
