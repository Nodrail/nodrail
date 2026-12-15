# Source once. Use a separate shell/subshell for each concurrent item.
nr_run() {
    python3 -m nodrail run "$@"
}

_nr_record() {
    if command -v timeout >/dev/null 2>&1; then
        timeout 5 python3 -m nodrail "$@" || :
    else
        python3 -m nodrail "$@" || :
    fi
}

nr_begin() {
    if [ -n "${_nr_ticket:-}" ]; then
        printf '%s\n' 'nodrail: interval already open' >&2
        return 1
    fi
    _nr_profile=$1
    _nr_ticket=$(_nr_record begin "$@")
}

nr_event() {
    if [ -n "${_nr_ticket:-}" ]; then
        _nr_record event "$_nr_profile" "$_nr_ticket" "$@"
    fi
}

nr_finish() {
    if [ -n "${_nr_ticket:-}" ]; then
        _nr_record finish "$_nr_profile" "$_nr_ticket" "$1"
    fi
    _nr_ticket=
}

nr_handoff() {
    local token=${_nr_ticket:-}
    _nr_ticket=
    NODRAIL_TICKET="$token" "$@"
}
