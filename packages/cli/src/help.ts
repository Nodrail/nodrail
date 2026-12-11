// What `nodrail --help` prints: every command, grouped, with its flags.
export const HELP = `nodrail — your Nodrail workspace from the terminal

Usage: nodrail <command> [options]

Stable: rules (policy …), policy lock, plan, apply, destroy and the Claude Code hook.
Everything else is preview and may change in a minor release; see docs/objects.

  login                  Sign in using your browser; --token-stdin for a personal token
  logout                 Forget the saved token
  whoami                 The person, workspace, role and scopes behind the token
  activity               Events; --q --agent --outcome --kind --range --run
  runs                   Runs; --q --agent --outcome --range --key name=value --job --job-outcome
  runs query [<name>]    Count finished steps by any field or key; --group-by --measure
  runs audit             What enforcement would have denied while the hook watched; --since 24h|7d|30d
  run <id>               One run and its timeline
  insights               Decision and rule numbers; --days 7|30|90
  rules pull [file]      The rules file (to stdout without a file)
  rules push <file>      Preview, show the diff, confirm and publish
  mcp                    Serve these reads to an MCP client over stdio; mcp --help

Project policy (offline, no account; run where nodrail.yaml is)
  add <module | ./file>  Add a catalog module (@nodrail/…) or a rules file
  policy lock            Review the permission changes and record them
  policy export --frozen The locked policy as one rules file, or an error
  import [<path>…]       Bring your agents, skills and MCP servers from Claude Code, Codex
                         and Copilot into nodrail.yaml; shows what it can't carry (preview)
                         --follow-links: also agent files linked from outside the project
                         --plugin <folder>: a Claude Code plugin's agents, skills and MCP servers
                         --watch: audit mode, no server: record what the policy would deny
  eject <agent> | --all  Write out an Agent read \`from\` a host file in full (preview)
  example [name] [dir]   Copy an example project, such as support-desk (preview)
  connect <url>          Connect this project, sign in if needed, then plan; --watch: audit mode
  connect --local        No server: the repository's policy decides; --watch: audit mode
  plan [folder]          What \`nodrail apply\` would set up for the team
  apply [folder]         Set up the team on its host, after showing the plan
  destroy [folder]       Remove generated setup and disconnect this machine
                         Published policy, history, connect: in nodrail.yaml and your
                         personal login stay. Use nodrail logout to end your login.
  status [folder]        Each host as apply set it up, next to what is there now (preview)
  observe <folder>       Record status in ~/.nodrail; the session-start hook runs it (preview)
  otel-headers           The header Claude Code's usage telemetry sends for the project it runs in; its otelHeadersHelper runs it (preview)
  plugin fetch [name]    Copy a plugin from git at its pinned commit; --check compares (preview)
  workspace publish      Make the lock here the revision your team should run (preview)
  workspace show         The team's intended revision next to the lock and each host (preview)
  contracts render <agent>      The receipt section for an agent's file (preview)
  contracts validate <t> <file> Check a sample against a contract, offline (preview)
  contracts explain <b|gate>    What a binding or gate asks for, and what satisfies it (preview)

Policies (offline, no account), the same as nodrail-policy
  policy init <pack>     A starter rules file: read-only or repo-work
  policy validate <dir>  Check rule files; also compile, eval, test --cases
  policy check|exec      <dir> -- <program>: allowed? exec also runs it
  policy hook <dir>      Claude Code hook; reads the event from stdin
  policy runs            What the local run ledger recorded
  policy --help          Every policy command and its flags
  connection run <file> <name>  Start a tool connection; hosts run this
  connector <name>       Nodrail's connectors: http-search, files-search, outbox

Evidence and budgets (engine level 5; a person runs these, never an agent)
  evidence run <name> -- <cmd>   Run a check and record what it wrote to $NODRAIL_EVIDENCE_OUT
  evidence submit <name>         From GitHub Actions: send a result to the control plane with the job's OIDC token
  evidence show <name>           Evidence recorded here, and the gates reading it
  budgets status                 Numeric budgets as the local run ledger counts them
  budgets reconcile <key>        Settle an unknown reservation: --consumed|--released --note
  outcome submit                 From GitHub Actions: send merged PRs' outcomes (counts only) with the job's OIDC token

Runs on this machine (a person runs these, never an agent)
  job run <name>                 Run a job nodrail.yaml declares: the host headless here, or its
                                 command; the brief from --event <file.json>; in its GitHub
                                 workflow, --github-event names the event; --dry-run shows it (preview)
  job report started|finished <name>
                                 In a connected job's workflow, its reporting jobs send the
                                 attempt's start and end with their OIDC token (preview)
  stop [run] --reason <text>     Stop a local run: every call in it is denied until it is resumed
  resume [run]                   Resume a stopped local run
  leases list                    List the run limit leases held in this Git clone
  leases release <session>       Release a session's leases once it ended (--confirm-ended)

Options
  --json                 Machine-readable output on stdout
  -e, --environment      An environment's slug (default: the workspace's)
  --url                  Nodrail's address, for self-hosting (or NODRAIL_URL)
  --workspace <slug>     Select the workspace for a management command
  --runtime              connect, plan, apply, destroy, status: claude-code, codex or copilot
  --usage-telemetry      plan, apply: send this machine's Claude Code usage to the project's
                         Nodrail, set in your own Claude Code settings (--no-usage-telemetry: don't)
  -y, --yes              Don't ask before publishing
  --limit, --cursor      Page size (1–100) and the next page's cursor
  -h, --help, -v, --version

The token comes from NODRAIL_TOKEN when set, else from \`nodrail login\`.
Never give a token that can publish to an agent Nodrail governs.`;
