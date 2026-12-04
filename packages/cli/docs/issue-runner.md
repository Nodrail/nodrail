# Issue runner

The issue runner recipe runs one session per issue and gives a developer, QA,
reviewer and gatekeeper a consistent hand-off. QA and the gatekeeper ask the
local Nodrail runtime to execute checks the project owner declared.

Add `@nodrail/issue-runner@1.0.0` to a Claude Code project. Declare a team
whose entry agent can dispatch `dev`, `qa`, `reviewer` and `gatekeeper`.
This example maps the module's evidence names to the project's checks:

```yaml
checks:
  qa-tests:
    command: [pnpm, test]
    timeout_seconds: 300
  release-checks:
    command: [pnpm, check]
    timeout_seconds: 300
```

Lock the project and apply it. Have the project operator configure the MCP
server for this checkout using `nodrail mcp --allow-checks`, starting it in
the project root. Permit the tool only for the agents that need to run checks.
The recipe gates pushes but grants none: add a narrowly scoped push allow rule
for the agent that publishes the issue branch. Keep that publishing/entry agent
separate from `dev`; the push gate's `since: dev` baseline advances on every
call by `dev`, including a denied push attempt.
The operator should run in an environment that isolates filesystem and network
access when the checkout or its scripts are untrusted. Checks execute project
code with the MCP process's user permissions.

1. Begin on a branch that names the issue or set `NODRAIL_ISSUE`. The policy
   reserves an issue slot for the session.
2. The developer makes the change. QA calls `nodrail_run_check` with
   `name: qa-tests`. The runtime records evidence when the command exits.
3. Dispatch the reviewer after the QA check passes. The reviewer ends its final
   message with this receipt for the reviewed revision:

   ```nodrail-receipt
   verdict: ship
   ```
4. The gatekeeper calls `nodrail_run_check` with `name: release-checks`.
   The push gate checks the reviewer receipt and both successful checks for
   the revision being pushed. If the work changes, run the checks and review
   again for the new revision.

The checks run with an argument vector from the locked project manifest.
Only the check name comes from the MCP call. A failed command records no
passing value, and a check whose work changes while it runs records no
revision. Local evidence is used by local or host-decided gates. A
control-plane-decided gate needs externally verified evidence from CI.
