"""Shell bridge for explicitly delimited intervals. stdout carries the token only."""

import sys
import json
import subprocess
from pathlib import Path
from . import Client, begin, annotate, finish
from .client import _current, best_effort


def run_command(name, argv):
    """Keep the caller's stdio and return the child's exit status."""
    client = Client()

    @client.observe(name)
    def invoke():
        parent = _current.get()
        try:
            # Only the operator supplies argv after the explicit -- separator.
            # Never source it from a receipt, a callback or the recipe.
            return subprocess.call(argv, env=parent.child_env() if parent else None)  # noqa: S603
        except FileNotFoundError:
            return 127
        except PermissionError:
            return 126

    code = invoke()
    return code if code >= 0 else 128 - code


@best_effort
def main(action, profile, *args):
    client = Client()
    if action == "begin":
        print(begin(client, profile, *args) or "")
    elif action == "finish":
        finish(client, profile, *args)
    elif action == "event":
        token, name, *fields = args
        annotate(client, profile, token, name, **dict(f.split("=", 1) for f in fields))
    else:
        raise ValueError("invalid action")


if __name__ == "__main__":
    if sys.argv[1:] in (["flush"], ["status"]):
        client = Client()
        ok = client.enabled and (sys.argv[1] == "status" or client.flush())
        print(json.dumps(client.diagnostics(), sort_keys=True))
        raise SystemExit(0 if ok else 1)
    elif sys.argv[1:2] == ["run"]:
        if len(sys.argv) < 5 or sys.argv[3] != "--":
            raise SystemExit("usage: python -m nodrail run NAME -- COMMAND [ARG ...]")
        raise SystemExit(run_command(sys.argv[2], sys.argv[4:]))
    elif sys.argv[1:] == ["shell"]:
        print(Path(__file__).with_name("shell.sh").resolve(strict=True))
    else:
        main(*sys.argv[1:])
