// Each agent's definition digest, as `nodrail apply` installs it beside the
// effective policy (`.nodrail/revisions.json`): the lock's own digests of
// the agent's instructions and skill files, with its Agent resource, in one
// digest per agent. The hook records it on each step the agent finishes
// (`revision`), so queries and scorecards can group by it and compare an
// agent before and after a change to its Skill. Read only when a step
// finishes; a file that is missing, too large or not apply's gives none.
import { readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { agentName } from "./names.ts";

/** Where apply writes it, from the project folder. */
export const REVISIONS_FILE = ".nodrail/revisions.json";
const NAME = "revisions.json";
const MAX_BYTES = 256 * 1024;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** The file's content: each agent's digest, by its name. */
export function revisionsText(agents: Readonly<Record<string, string>>) {
  const sorted = Object.fromEntries(
    Object.entries(agents)
      .map(([name, digest]) => [agentName(name), digest] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  return `${JSON.stringify({ version: 1, agents: sorted }, null, 2)}\n`;
}

function readRevisions(file: string): Map<string, string> {
  const found = new Map<string, string>();
  try {
    if (statSync(file).size > MAX_BYTES) return found;
    const body = JSON.parse(readFileSync(file, "utf8")) as unknown;
    const agents = (body as { version?: unknown; agents?: unknown } | null)
      ?.agents;
    if ((body as { version?: unknown }).version !== 1) return found;
    if (agents === null || typeof agents !== "object") return found;
    for (const [name, digest] of Object.entries(agents))
      if (typeof digest === "string" && DIGEST.test(digest))
        found.set(name, digest);
  } catch {
    // None: the steps record no revision.
  }
  return found;
}

/**
 * The digest of an agent's definition, read once from the file beside the
 * one policy file the hook runs with (`.nodrail/effective.yaml`); null for
 * a policy read from elsewhere, or an agent the file doesn't name.
 */
export function revisionReader(paths: readonly string[]) {
  const policy = paths.length === 1 ? paths[0]! : null;
  let read: Map<string, string> | null = null;
  return (agent: string): string | null => {
    if (!policy || basename(dirname(policy)) !== ".nodrail") return null;
    read ??= readRevisions(join(dirname(policy), NAME));
    return read.get(agentName(agent)) ?? null;
  };
}
