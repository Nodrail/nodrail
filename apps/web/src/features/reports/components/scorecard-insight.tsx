import { DataTitle } from "@/components/app/data-table";
import type { getScorecard } from "@/server/modules/reports/scorecard";
import type { ReportWindow } from "@/contracts/v1/reports";
import { shareLabel } from "../presentation";
import { InsightSection, InsightTable } from "./insight-parts";

const usd = (cost: string | null | undefined) =>
  cost == null ? "—" : `$${cost}`;

function ScorecardGrouping({
  field,
  days,
}: {
  field: string | null;
  days: ReportWindow;
}) {
  return (
    <form method="get" className="mb-3 flex flex-wrap items-end gap-2">
      <input type="hidden" name="days" value={days} />
      <label className="grid gap-1 text-sm">
        Reportable field path
        <input
          name="field"
          defaultValue={field ?? ""}
          placeholder="team or ticket.id"
          className="h-9 min-w-56 rounded-md border border-border bg-background px-2"
        />
      </label>
      <button
        className="h-9 rounded-md border border-border px-3 text-sm"
        type="submit"
      >
        Group scorecard
      </button>
    </form>
  );
}

export function ScorecardInsight({
  scorecard,
  days,
}: {
  scorecard: Awaited<ReturnType<typeof getScorecard>>;
  days: ReportWindow;
}) {
  return (
    <InsightSection
      question="Agent scorecard"
      description="Executions and distinct agents are counted separately. First verdicts are compared with the current gate requirements."
    >
      <ScorecardGrouping field={scorecard.field} days={days} />
      {scorecard.fieldCoverage && (
        <p className="mb-3 text-sm text-muted-foreground">
          {scorecard.fieldCoverage.attributed} of{" "}
          {scorecard.fieldCoverage.executions} executions have a value for this
          field.
        </p>
      )}
      <InsightTable
        label="Agent scorecard"
        empty={
          scorecard.rows.length
            ? null
            : "No recorded agent activity in this window."
        }
        headings={[
          scorecard.field ?? (scorecard.by === "issue" ? "Issue" : "Agent"),
          "Agents",
          "Executions",
          "Steps",
          "First pass",
          "Gate holds",
          ...(scorecard.field
            ? []
            : ["Spend", "Per merged PR", "Per surviving PR"]),
        ]}
      >
        {scorecard.rows.map(
          ({
            key,
            agents,
            executions,
            steps,
            firstPass,
            gate,
            measuredUsage,
            outcomes,
          }) => (
            <tr key={JSON.stringify(key)}>
              <td>
                <DataTitle>
                  {key === null
                    ? "Unattributed"
                    : scorecard.field
                      ? JSON.stringify(key)
                      : String(key)}
                </DataTitle>
              </td>
              <td>{agents}</td>
              <td>{executions}</td>
              <td>{steps}</td>
              <td>{shareLabel(firstPass)}</td>
              <td>{shareLabel({ count: gate.held, of: gate.evaluated })}</td>
              {!scorecard.field && <td>{usd(measuredUsage?.costUsd)}</td>}
              {!scorecard.field && <td>{usd(outcomes?.costPerMergedUsd)}</td>}
              {!scorecard.field && (
                <td>{usd(outcomes?.costPerSurvivingUsd)}</td>
              )}
            </tr>
          ),
        )}
      </InsightTable>
    </InsightSection>
  );
}
