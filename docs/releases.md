# Releases and verification

The Go engine, native host plugins and shared marketplace use one version. The Python SDK has a separate version. One GitHub preview can contain both. A prerelease flag applies to the whole GitHub release. Python distributions are attached as files. There is no automatic registry publication.

## Verify downloads

Choose assets from the same [release](https://github.com/Nodrail/nodrail/releases). Download the corresponding `SHA256SUMS` or `PYTHON-SHA256SUMS`. Check the digest for the exact file and verify the GitHub build attestation before running a binary. This example uses the Apple silicon executable.

```sh
file=nodrail-observe-0.1.1-darwin-arm64
awk -v file="$file" '$2 == file' SHA256SUMS | shasum -a 256 -c - &&
  gh attestation verify "$file" --repo Nodrail/nodrail --signer-workflow Nodrail/nodrail/.github/workflows/release.yml &&
  install -m 755 "$file" ./nodrail
./nodrail version
```

For a complete release directory, use `shasum -a 256 -c SHA256SUMS` and `shasum -a 256 -c PYTHON-SHA256SUMS`. Check the attestation commit against the release tag. Keep the plugin directory intact after extraction. See [plugin installation](operator.md#enable-a-plugin).

## Prepare the next version

Use a clean branch. Change one component at a time. Choose patch, minor or major according to the public contract. Update the changelog and install examples in the same PR.

```sh
make versions
make bump PRODUCT=engine PART=patch
# For an independent Python change, use PRODUCT=python.
make versions
python3 -B scripts/test_version.py
```

The version tool checks every managed reference before modifying it. A mismatch fails the check. Submit a PR, wait for checks, and use the exact resulting main commit for release.

## Stage and publish

The release workflow builds on Linux, cross-compiles the four targets, verifies digests and tests the installed wheel against the native Linux recorder. Pull requests cannot sign artifacts. A separate main-only job attests the build without checking out or running candidate code.

1. Verify the selected commit is on the protected main branch. Check tests, coverage, dependency and workflow checks, CodeQL, Scorecard and the release build. Inspect findings directly.
2. Download the matching release workflow artifact with `gh run download RUN_ID -n nodrail-COMMIT_SHA`. Verify every checksum and attestation, including the source commit. Smoke-test the matching native build on macOS and Linux.
3. Stage a draft GitHub release targeting that exact commit with the tag, changelog, 18 packages, two manifests and the verified provenance bundle. Confirm that the signed statement lists all 20 exact digests. Verify uploaded files and mark previews as prereleases. Publication locks the tag and assets. Correct mistakes in a new release.

## Python build inputs

CI uses CPython 3.12 and Linux x86-64 wheels. Regenerate each lock from the repository root with uv, review version and digest changes and run the package workflow. Local builds use isolated build environments by default. CI installs the locked build backend into a fresh environment and disables network resolution during the build.

```sh
for name in package quality audit; do
  uv pip compile --python-version 3.12 --python-platform x86_64-unknown-linux-gnu \
    --only-binary :all: --generate-hashes --no-header --no-annotate \
    --output-file ".github/python/$name.txt" ".github/python/$name.in"
done
```
