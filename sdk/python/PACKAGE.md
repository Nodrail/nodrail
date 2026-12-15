# Nodrail for Python

Time a function or subprocess, connect it to its parent, and report a result through the local Nodrail recorder. The recorder applies your YAML recipe and sends OpenTelemetry logs, traces and metrics to your receiver. Importing the SDK leaves the application unchanged.

## Before running a measurement

Use Python 3.9 or later on macOS or Linux. Install the matching [Nodrail recorder](https://github.com/Nodrail/nodrail/releases) separately. [Verify the checksums and signed build provenance](https://github.com/Nodrail/nodrail/blob/main/docs/releases.md) before installation. This package contains the Python adapter and shell helpers. It has no third-party runtime dependencies.

In a new directory with the recorder on PATH and your OTLP/HTTP receiver listening on port 4318, run

```sh
nodrail init
export NODRAIL_CONFIG="$PWD/nodrail.yaml"
export NODRAIL_BIN="$(command -v nodrail)"
export NODRAIL_OTLP_ENDPOINT=http://127.0.0.1:4318
nodrail validate
```

```python
import nodrail

client = nodrail.instrument()
if not client.enabled:
    raise RuntimeError(client.diagnostics())

@nodrail.observe("clean")
def clean(rows):
    return [row.strip() for row in rows]

print(clean([" north", "west "]))
print(client.diagnostics())
```

Run `nodrail flush` and check for a `nodrail.duration` sample. A successful function call alone cannot confirm delivery. Review the [SDK guide](https://github.com/Nodrail/nodrail/blob/main/sdk/python/README.md) for field selection, subprocess matching, receipts and recovery.
