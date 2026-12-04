import { DataTitle } from "@/components/app/data-table";
import type { getScorecard } from "@/server/modules/reports/scorecard";
import { shareLabel } from "../presentation";
import { InsightSection, InsightTable } from "./insight-parts";

const usd = (cost: string | null | undefined) =>
  cost == null ? "—" : `$${cost}`;

export function ScorecardInsight({
  scorecard,
}: {
  scorecard: Awaited<ReturnType<typeof getScorecard>>;
}) {
  return (
    <InsightSection
      question="Agent scorecard"
      description="First verdicts are compared with the current gate requirements. Spend includes measured and estimated usage."
    >
      <InsightTable
        label="Agent scorecard"
        empty={
          scorecard.rows.length
            ? null
            : "No recorded agent activity in this window."
        }
        headings={[
          "Agent",
          "Steps",
          "First pass",
          "Gate holds",
          "Spend",
          "Per merged PR",
          "Per surviving PR",
        ]}
      >
        {scorecard.rows.map(
          ({ key, steps, firstPass, gate, measuredUsage, outcomes }) => (
            <tr key={key ?? ""}>
              <td>
                <DataTitle>{key ?? "Unattributed"}</DataTitle>
              </td>
              <td>{steps}</td>
              <td>{shareLabel(firstPass)}</td>
              <td>{shareLabel({ count: gate.held, of: gate.evaluated })}</td>
              <td>{usd(measuredUsage?.costUsd)}</td>
              <td>{usd(outcomes?.costPerMergedUsd)}</td>
              <td>{usd(outcomes?.costPerSurvivingUsd)}</td>
            </tr>
          ),
        )}
      </InsightTable>
    </InsightSection>
  );
}
