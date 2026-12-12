// What `nodrail plan` says about audit mode (`connect.enforce: watch`): that
// it is there to try on a repository that already has host setup, and, on a
// watched project, how many calls the policy would have denied.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { localAudit } from "../commands/audit.ts";
import { discover } from "../import/discover.ts";
import { MANIFEST_FILE } from "../project/lockfile.ts";
import { HOST_NAMES } from "./state.ts";
import type { SetupPlan } from "./plan.ts";

type Env = Record<string, string | undefined>;

/** The hosts whose setup (agents, hooks, plugins, MCP servers) is already here. */
function hostsHere(root: string, home: string, env: Env) {
  try {
    return discover({
      root,
      home,
      env,
      agents: [],
      skills: [],
      mcp: [],
      user: false,
      followLinks: false,
    }).hosts;
  } catch {
    // Unreadable host files are import's to report, not plan's.
    return [];
  }
}

export const AUDIT_COMMANDS =
  "nodrail import --watch --yes, nodrail add @nodrail/read-only (or your rules file), nodrail apply";

/**
 * Plan's answer where there is no nodrail.yaml yet: when host setup is
 * here, how to watch it with no server; null when there is a manifest.
 */
export function noManifestHint(root: string, home: string, env: Env) {
  if (existsSync(join(root, MANIFEST_FILE))) return null;
  const hosts = hostsHere(root, home, env);
  if (hosts.length === 0) return null;
  return `No ${MANIFEST_FILE} here. This repository already has ${hosts.map((host) => HOST_NAMES[host]).join(" and ")} setup, so audit mode is available with no server: run ${AUDIT_COMMANDS}. The hook then records what the policy would deny and blocks nothing; nodrail runs audit lists it.`;
}

export type PlanAudit = { since: "7d"; would_deny: number } | null;

/** The line plan prints on a watched project, connected or not. */
export const auditLine = ({ would_deny: total }: NonNullable<PlanAudit>) =>
  `Audit: ${total} call${total === 1 ? "" : "s"} would have been denied in the last 7 days; nodrail runs audit lists them by rule.`;

/**
 * The command that turns audit mode on here, as it runs: with `--runtime`
 * when nodrail.yaml sets up more than one host, since connect asks which.
 */
const watchCommand = (plan: SetupPlan) =>
  `nodrail connect --local --watch${plan.runtimes.length > 1 ? ` --runtime ${plan.runtime}` : ""}`;

/**
 * Audit mode in the plan: on a watched project, the calls the policy would
 * have denied in the last 7 days (see auditLine); on one with no `connect:`
 * never applied here, a note with the command that turns audit mode on.
 */
export function auditNotes(
  plan: SetupPlan,
  root: string,
  env: Env,
): { audit: PlanAudit; notes: string[] } {
  if (plan.connect?.enforce === "watch") {
    const { total, notes } = localAudit(root, env, "7d");
    return {
      audit: { since: "7d", would_deny: total },
      // Files the audit couldn't read; the count is printed beside the hook status.
      notes,
    };
  }
  if (plan.connect === null && plan.state === null)
    return {
      audit: null,
      notes: [
        `Audit mode is available: ${watchCommand(plan)} records what this policy would deny and blocks nothing, with no server.`,
      ],
    };
  return { audit: null, notes: [] };
}
