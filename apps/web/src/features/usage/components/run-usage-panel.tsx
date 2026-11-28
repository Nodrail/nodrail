import { Card, FactList } from "@/components/app/card";
import { DataEmpty, DataTable } from "@/components/app/data-table";
import {
  AGENT_SCOPES,
  MEASURED_USAGE_LABEL,
  TOKEN_TYPES,
  type AgentScope,
  type RunUsageDto,
} from "@/contracts/v1/usage";
import { formatUtc } from "@/lib/time";
import {
  tokenTypeLabels,
  tokensLabel,
  totalTokens,
  usdLabel,
} from "../presentation";

const scopeLabels: Record<AgentScope, string> = {
  main: "Main agent",
  subagent: "Subagents",
  auxiliary: "Auxiliary (summaries, compaction)",
};

/**
 * What the run's sessions cost, as the agents' own telemetry measured it:
 * the cost, tokens by type, and the split by model and by agent. Apart
 * from what an agent reported about itself in a step's receipt.
 */
export function RunUsagePanel({ usage }: { usage: RunUsageDto | null }) {
  return (
    <section aria-label="Measured usage" data-slot="run-usage-panel">
      <Card
        title="Usage"
        description={`${MEASURED_USAGE_LABEL}: what the host agent's own telemetry counted for the sessions that worked in this run.`}
      >
        {usage ? <UsageDetails usage={usage} /> : <NoUsage />}
      </Card>
    </section>
  );
}

function NoUsage() {
  return (
    <DataEmpty>
      No telemetry from this run&apos;s sessions yet. Claude Code sends it once{" "}
      <code>nodrail apply</code> sets it up; Codex and Copilot don&apos;t yet.
    </DataEmpty>
  );
}

function UsageDetails({ usage }: { usage: RunUsageDto }) {
  return (
    <div className="grid gap-4">
      <FactList
        facts={[
          {
            label: "Cost",
            value: usdLabel(usage.costUsd) ?? "Not measured (tokens only)",
          },
          { label: "Tokens", value: tokensLabel(totalTokens(usage.tokens)) },
          ...TOKEN_TYPES.map((type) => ({
            label: tokenTypeLabels[type],
            value: tokensLabel(usage.tokens[type]),
          })),
          {
            label: "Measured through",
            value: usage.measuredThrough
              ? formatUtc(usage.measuredThrough)
              : "—",
          },
        ]}
      />
      <DataTable aria-label="Usage by model">
        <thead>
          <tr>
            <th scope="col">Model</th>
            <th scope="col">Cost</th>
            {TOKEN_TYPES.map((type) => (
              <th key={type} scope="col">
                {tokenTypeLabels[type]}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {usage.byModel.map((row) => (
            <tr key={row.model ?? "unknown"} data-slot="usage-model">
              <td>{row.model ?? "Unknown model"}</td>
              <td>{usdLabel(row.costUsd) ?? "—"}</td>
              {TOKEN_TYPES.map((type) => (
                <td key={type}>{tokensLabel(row.tokens[type])}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </DataTable>
      <DataTable aria-label="Tokens by agent">
        <thead>
          <tr>
            <th scope="col">Agent</th>
            <th scope="col">Tokens</th>
          </tr>
        </thead>
        <tbody>
          {AGENT_SCOPES.filter(
            (scope) => totalTokens(usage.byScope[scope]) > 0,
          ).map((scope) => (
            <tr key={scope} data-slot="usage-scope">
              <td>{scopeLabels[scope]}</td>
              <td>{tokensLabel(totalTokens(usage.byScope[scope]))}</td>
            </tr>
          ))}
        </tbody>
      </DataTable>
    </div>
  );
}
