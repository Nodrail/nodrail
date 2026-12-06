import type { ReactNode } from "react";
import { BUDGET_LABELS, amountText } from "@nodrail/sdk";
import { Card } from "@/components/app/card";
import { DataEmpty, DataTable } from "@/components/app/data-table";
import { StatusBadge } from "@/components/app/status-badge";
import type { Tone } from "@/components/app/tones";
import {
  TELEMETRY_BUDGET_NOTE,
  type TelemetryBudgetStandingDto,
} from "@/contracts/v1/telemetry-budgets";
import { formatUtc } from "@/lib/time";

const across = {
  run: "each run",
  environment: "the environment",
  person: "each person",
} as const;

/** A window in words: "Per run, each run", "Per day, each person". */
export const windowLabel = ({ window }: TelemetryBudgetStandingDto) =>
  `Per ${window.per}, ${across[window.across]}`;

export const standingStates: Record<
  TelemetryBudgetStandingDto["state"],
  { tone: Tone; text: string }
> = {
  ok: { tone: "success", text: "Within budget" },
  lever: { tone: "warning", text: "Past a model lever" },
  exhausted: { tone: "danger", text: "Used up · work denied" },
};

/**
 * A standing's state in words. Past a lever's share, it names the lever:
 * starting a subagent on that model is denied, other work goes on. A spend
 * budget held by usage with no known price says so.
 */
export function stateLabel({
  state,
  lever,
  unpricedTokens,
}: TelemetryBudgetStandingDto) {
  if (unpricedTokens)
    return `${unpricedTokens.toLocaleString("en-US")} tokens unpriced · work denied`;
  if (state === "lever" && lever)
    return `Past ${lever.atPercent} % · subagents on ${lever.model} denied`;
  return standingStates[state].text;
}

/** Used of limit, in the budget's unit, with how much of it is gone. */
export function usedLabel(standing: TelemetryBudgetStandingDto) {
  const { unit, used, limit } = standing;
  const percent = Math.floor((used * 100) / limit);
  return `${amountText(unit, used)} of ${amountText(unit, limit)} (${percent} %)`;
}

/**
 * The Budgets tab's telemetry budgets: what the agents' own telemetry
 * measured against each budget's limit, by the window it counts (the
 * environment, a person, a run), and whether further work is denied. A run's
 * page shows the same table for that run's windows, with its own words for
 * an empty one.
 */
export function TelemetryBudgets({
  standings,
  empty,
}: {
  standings: TelemetryBudgetStandingDto[];
  empty?: ReactNode;
}) {
  return (
    <section aria-label="Telemetry budgets" data-slot="telemetry-budgets">
      <Card
        title="Telemetry budgets"
        description={`${BUDGET_LABELS["measured-spend"]}. ${TELEMETRY_BUDGET_NOTE}`}
      >
        {standings.length ? (
          <DataTable aria-label="Telemetry budget standing">
            <thead>
              <tr>
                <th scope="col">Budget</th>
                <th scope="col">Window</th>
                <th scope="col">Used</th>
                <th scope="col">State</th>
                <th scope="col">Measured through</th>
              </tr>
            </thead>
            <tbody>
              {standings.map((standing, index) => (
                <tr key={`${standing.id}:${standing.scope ?? ""}:${index}`}>
                  <td>
                    {standing.name}
                    <small className="block text-muted-foreground">
                      {standing.id}
                    </small>
                  </td>
                  <td>
                    {windowLabel(standing)}
                    {standing.scope ? (
                      <small className="block text-muted-foreground">
                        {standing.scope}
                      </small>
                    ) : null}
                  </td>
                  <td>{usedLabel(standing)}</td>
                  <td>
                    <StatusBadge tone={standingStates[standing.state].tone}>
                      {stateLabel(standing)}
                    </StatusBadge>
                  </td>
                  <td>
                    {standing.measuredThrough
                      ? formatUtc(standing.measuredThrough)
                      : "Nothing measured yet"}
                  </td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        ) : (
          <DataEmpty>
            {empty ?? (
              <>
                Only admins and policy managers see where telemetry budgets
                stand: their windows add up every agent&apos;s usage.
              </>
            )}
          </DataEmpty>
        )}
      </Card>
    </section>
  );
}
