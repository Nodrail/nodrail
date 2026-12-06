import { DataTitle } from "@/components/app/data-table";
import type { getScorecard } from "@/server/modules/reports/scorecard";
import type { ReportWindow } from "@/contracts/v1/reports";
import { breakdownKey } from "@/contracts/v1/keys";
import { shareLabel } from "../presentation";
import { InsightSection, InsightTable } from "./insight-parts";

const usd = (cost: string | null | undefined) =>
  cost == null ? "—" : `$${cost}`;

function ScorecardGrouping({
  field,
  days,
  invalid,
}: {
  field: string | null;
  days: ReportWindow;
  invalid?: string;
}) {
  return (
    <form method="get" className="mb-3 flex flex-wrap items-end gap-2">
      <input type="hidden" name="days" value={days} />
      <label className="grid gap-1 text-sm">
        Reportable field path
        <input
          name="field"
          defaultValue={invalid ?? field ?? ""}
          aria-invalid={invalid !== undefined || undefined}
          aria-describedby={
            invalid !== undefined ? "scorecard-field-error" : undefined
          }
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
      {invalid !== undefined && (
        <p
          id="scorecard-field-error"
          role="alert"
          className="basis-full text-sm text-destructive"
        >
          {`"${invalid}" isn't a field path. Use up to four names joined by dots, each starting with a letter, such as team or ticket.id. The scorecard below is grouped by agent.`}
        </p>
      )}
    </form>
  );
}

const COUNTED =
  "Executions and distinct agents are counted separately. First verdicts are compared with the current gate requirements.";
const SPEND = "Spend includes measured and estimated usage.";
const FIELD_SOURCE =
  "Field values come from the receipts agents report about their own work.";

function FieldCoverage({
  coverage,
}: {
  coverage: { attributed: number; executions: number };
}) {
  return (
    <p className="mb-3 text-sm text-muted-foreground">
      {coverage.attributed} of {coverage.executions} executions have a value for
      this field.
    </p>
  );
}

/** What the rows are grouped by: an agent, or a key's name. */
const groupedBy = (by: string) => breakdownKey(by) ?? "Agent";

export function ScorecardInsight({
  scorecard,
  days,
  invalidField,
}: {
  scorecard: Awaited<ReturnType<typeof getScorecard>>;
  days: ReportWindow;
  invalidField?: string;
}) {
  return (
    <InsightSection
      question="Agent scorecard"
      description={`${COUNTED} ${scorecard.field ? FIELD_SOURCE : SPEND}`}
    >
      <ScorecardGrouping
        field={scorecard.field}
        days={days}
        invalid={invalidField}
      />
      {scorecard.fieldCoverage && (
        <FieldCoverage coverage={scorecard.fieldCoverage} />
      )}
      <InsightTable
        label="Agent scorecard"
        empty={
          scorecard.rows.length
            ? null
            : "No recorded agent activity in this window."
        }
        headings={[
          scorecard.field ?? groupedBy(scorecard.by),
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
