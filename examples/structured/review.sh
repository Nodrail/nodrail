#!/bin/sh
# Example team runner. Read a review task on stdin. Run from observe-core/.
set -eu
case "${1:-}" in
  codex|claude) ;;
  *) echo 'usage: sh examples/structured/review.sh codex|claude MODEL < task.txt' >&2; exit 2 ;;
esac
: "${2:?provide a model name}"
: "${NODRAIL_OTLP_ENDPOINT:?set your collector base URL}"
export NODRAIL_CONFIG="$PWD/examples/structured/nodrail.yaml"
umask 077
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
./nodrail schema review_result > "$work/schema.json"
ctx=$(./nodrail stage start review --actor reviewer)
NODRAIL_RUN=$(printf '%s' "$ctx" | jq -er '.context.run')
NODRAIL_ATTEMPT=$(printf '%s' "$ctx" | jq -er '.context.attempt')
export NODRAIL_RUN NODRAIL_ATTEMPT

# A completed stage measures time even when the host returns no valid receipt.
result=0
case "$1" in
  codex)
    codex exec --ephemeral --sandbox read-only --model "$2" \
      --output-schema "$work/schema.json" -o "$work/result.json" - \
      > "$work/stdout" || result=$?
    ;;
  claude)
    claude -p --model "$2" --output-format json \
      --json-schema "$(cat "$work/schema.json")" > "$work/response.json" &&
      jq -ec 'select(.is_error == false and .subtype == "success") |
              .structured_output | select(type == "object")' \
        "$work/response.json" > "$work/result.json" || result=$?
    ;;
esac
if [ "$result" -eq 0 ]; then
  ./nodrail receipt review_result < "$work/result.json" || result=$?
fi
./nodrail stage end review
exit "$result"
