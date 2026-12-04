import { homedir } from "node:os";
import { NodrailApi } from "../api.ts";
import { heldBackToken, resolveToken, resolveUrl } from "../config.ts";
import { createLocalServer, createServer } from "./server.ts";
import { readFlags } from "./flags.ts";
import { registerCheckTools } from "./check-tools.ts";

export const HELP = `nodrail mcp — Nodrail for MCP clients, over stdio

Usage: nodrail mcp [--allow-publish] [--allow-checks] [--client-confirms] [--environment <slug>] [--url <url>]

Reads Activity, runs, measured spend, live runs, PR outcomes, Insights and
rules with a personal token (NODRAIL_TOKEN, else the one saved by
\`nodrail login\`). NODRAIL_URL or --url for self-hosting; --environment
<slug> for an environment other than the workspace's default.

Without a token, list_receipts and get_agent_scorecard read the local run
ledger of the folder where the server starts.

  --allow-publish     Offer publish_rules, if the token can publish rules
  --allow-checks      Run the project's declared local checks on request
  --client-confirms   Publish even when the client can't ask the
                      person through MCP; its own per-call prompt must be on

Never give a token that can publish to an agent Nodrail governs: it could
rewrite the rules that hold it.`;

type Env = Record<string, string | undefined>;

/** Builds the server for this command line, or explains why it can't. */
export async function serverFor(
  argv: string[],
  env: Env,
  options: {
    home?: string;
    fetch?: typeof fetch;
    cwd?: string;
    /** Where to say the server runs on this machine only. */
    note?: (text: string) => void;
  } = {},
) {
  const flags = readFlags(argv);
  const url = resolveUrl(env, flags.url);
  const token = await resolveToken(env, options.home ?? homedir(), url);
  const local = { cwd: options.cwd ?? process.cwd(), env };
  if (!token) {
    if (flags["allow-publish"])
      throw new Error(
        `--allow-publish needs a Nodrail token. Set NODRAIL_TOKEN to a personal token (ndp_…), or run \`nodrail login\`.${heldBackToken(env, url)}`,
      );
    options.note?.(
      `No Nodrail token: serving this machine's run ledger only (list_receipts, get_agent_scorecard). Set NODRAIL_TOKEN or run \`nodrail login\` for the rest.${heldBackToken(env, url)}`,
    );
    const server = createLocalServer(local);
    if (flags["allow-checks"]) registerCheckTools(server, local, options.home);
    return server;
  }
  const api = new NodrailApi({
    token,
    url,
    environment: flags.environment,
    fetch: options.fetch,
  });
  const me = await api.me();
  const server = createServer({
    api,
    me,
    allowPublish: flags["allow-publish"],
    clientConfirms: flags["client-confirms"],
    local,
  });
  if (flags["allow-checks"]) registerCheckTools(server, local, options.home);
  return server;
}
