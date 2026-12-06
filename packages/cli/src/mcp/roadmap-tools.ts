import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { grouping } from "./key-inputs.ts";
import { answer, type ServerOptions } from "./results.ts";

// The one console's reads (M6), for MCP clients: a run's whole page, measured
// spend, the runs active now, merged PRs' outcomes and the overview's
// dashboard. All read-only: a stop shows only as the `stop` field of run
// reads, and no tool stops, resumes or pauses anything.

const readOnly = { readOnlyHint: true, openWorldHint: false } as const;

const MEASURED =
  " Cost and tokens are as the agents' own telemetry measured them (about a minute behind); USD is a decimal string.";

export function registerRoadmapTools(
  server: McpServer,
  { api }: ServerOptions,
) {
  server.registerTool(
    "get_run_overview",
    {
      description:
        "Everything one run's page shows but its timeline: its summary and status, measured usage by model, `stop` (who stopped it and why), live sessions, the PR it merged as, where telemetry budgets stand for it, what its loop guards did, and other runs that changed the same files (counted by digest)." +
        MEASURED,
      inputSchema: { id: z.uuid() },
      annotations: readOnly,
    },
    ({ id }) => answer(() => api.runOverview(id)),
  );
  server.registerTool(
    "get_spend",
    {
      description:
        "Measured spend in the environment over the last 24 hours, 7, 30 or 90 days, by model, person, project, Nodrail agent or a declared key (key.<name>, such as key.issue: the value each run shared), the most expensive first. A person who doesn't see the whole workspace sees only their own." +
        MEASURED,
      inputSchema: {
        range: z.enum(["24h", "7d", "30d", "90d"]).optional(),
        by: grouping(["model", "person", "project", "agent"]).optional(),
      },
      annotations: readOnly,
    },
    (query) => answer(() => api.spend(query)),
  );
  server.registerTool(
    "list_active_runs",
    {
      description:
        "The runs with a live session now, each with its sessions and whether it is idle, the pairs that changed the same files (counted by digest, never paths), and the order to merge them in. `project` narrows to one enrolled project.",
      inputSchema: { project: z.uuid().optional() },
      annotations: readOnly,
    },
    (query) => answer(() => api.activeRuns(query)),
  );
  server.registerTool(
    "list_pr_outcomes",
    {
      description:
        "Pull requests merged in the last 7, 30 or 90 days, as CI computed them with git: the values of the shared keys its branch gives (keys: in nodrail.yaml), merged unmodified, reverted, churned lines, whether it survived, and its run's measured cost." +
        MEASURED,
      inputSchema: { range: z.enum(["7d", "30d", "90d"]).optional() },
      annotations: readOnly,
    },
    (query) => answer(() => api.outcomes(query)),
  );
  server.registerTool(
    "get_dashboard",
    {
      description:
        "The overview at a glance: spend today (since midnight UTC), cost per surviving PR over 30 days, active and idle runs, stuck runs (idle, or a loop guard denied a call in the last hour), stopped runs and conflicts between active runs." +
        MEASURED,
      annotations: readOnly,
    },
    () => answer(() => api.dashboard()),
  );
}
