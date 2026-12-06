import {
  MEASURED_USAGE_LABEL,
  type SpendBreakdownDto,
  type SpendRange,
} from "@/contracts/v1/usage";
import { breakdownHeading } from "@/features/reports/breakdowns";
import {
  Figures,
  InsightSection,
  InsightTable,
  SubHeading,
} from "@/features/reports/components/insight-parts";
import { sumUsd } from "@/lib/usd";
import { costLabel, tokensLabel, totalTokens } from "../presentation";

const rangeWords: Record<SpendRange, string> = {
  "24h": "the last 24 hours",
  "7d": "the last 7 days",
  "30d": "the last 30 days",
  "90d": "the last 90 days",
};

/** The sum of a breakdown's costs, exactly, or null when none was measured. */
export const totalUsd = (rows: SpendBreakdownDto["rows"]) =>
  sumUsd(rows.map((row) => row.costUsd));

/** The sum of a breakdown's costs, their estimated parts and unpriced tokens. */
const totalCost = (rows: SpendBreakdownDto["rows"]) => ({
  costUsd: totalUsd(rows),
  estimatedCostUsd: sumUsd(rows.map((row) => row.estimatedCostUsd)),
  unpricedTokens: rows.reduce((sum, row) => sum + row.unpricedTokens, 0),
});

/**
 * Measured spend in the window: what the agents' own telemetry counted,
 * by model, person, repo (the enrolled project), Nodrail agent and each
 * key the environment shares. Never what an agent reported about itself.
 */
export function SpendInsight({
  spend,
  range,
}: {
  /** By breakdown (`model`, …, `key.<name>`), in the order shown. */
  spend: { model: SpendBreakdownDto } & Record<string, SpendBreakdownDto>;
  range: SpendRange;
}) {
  const byModel = spend.model.rows;
  const empty = byModel.length === 0;
  return (
    <InsightSection
      question="What does agent work cost?"
      description={`${MEASURED_USAGE_LABEL}, over ${rangeWords[range]}. Agent-reported figures are on each step.`}
    >
      <Figures
        figures={[
          {
            label: "Measured spend",
            value: empty
              ? null
              : (costLabel(totalCost(byModel)) ?? "Tokens only"),
            hint: empty ? "No telemetry arrived in this window." : undefined,
          },
          {
            label: "Tokens",
            value: empty
              ? null
              : tokensLabel(
                  byModel.reduce(
                    (sum, row) => sum + totalTokens(row.tokens),
                    0,
                  ),
                ),
          },
        ]}
      />
      {Object.entries(spend).map(([by, breakdown]) => (
        <div key={by}>
          <SubHeading>{breakdownHeading(by)}</SubHeading>
          <InsightTable
            label={`Spend ${breakdownHeading(by).toLowerCase()}`}
            headings={[breakdownHeading(by).slice(3), "Cost", "Tokens"]}
            empty={
              breakdown.rows.length === 0
                ? "Nothing measured in this window."
                : null
            }
          >
            {breakdown.rows.map((row) => (
              <tr key={row.key} data-slot="spend-row">
                <td>{row.label}</td>
                <td>{costLabel(row) ?? "—"}</td>
                <td>{tokensLabel(totalTokens(row.tokens))}</td>
              </tr>
            ))}
          </InsightTable>
        </div>
      ))}
    </InsightSection>
  );
}
