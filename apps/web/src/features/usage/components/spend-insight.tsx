import {
  MEASURED_USAGE_LABEL,
  SPEND_BREAKDOWNS,
  type SpendBreakdown,
  type SpendBreakdownDto,
  type SpendRange,
} from "@/contracts/v1/usage";
import {
  Figures,
  InsightSection,
  InsightTable,
  SubHeading,
} from "@/features/reports/components/insight-parts";
import { tokensLabel, totalTokens, usdLabel } from "../presentation";

const headings: Record<SpendBreakdown, string> = {
  model: "By model",
  person: "By person",
  project: "By repo",
  agent: "By agent",
};

const rangeWords: Record<SpendRange, string> = {
  "24h": "the last 24 hours",
  "7d": "the last 7 days",
  "30d": "the last 30 days",
};

/** The sum of a breakdown's costs, as text, or null when none was measured. */
function totalUsd(rows: SpendBreakdownDto["rows"]) {
  const costs = rows.flatMap((row) =>
    row.costUsd ? [Number(row.costUsd)] : [],
  );
  return costs.length ? String(costs.reduce((a, b) => a + b, 0)) : null;
}

/**
 * Measured spend in the window: what the agents' own telemetry counted,
 * by model, person, repo (the enrolled project) and Nodrail agent. Never
 * what an agent reported about itself.
 */
export function SpendInsight({
  spend,
  range,
}: {
  spend: Record<SpendBreakdown, SpendBreakdownDto>;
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
              : (usdLabel(totalUsd(byModel)) ?? "Tokens only"),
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
      {SPEND_BREAKDOWNS.map((by) => (
        <div key={by}>
          <SubHeading>{headings[by]}</SubHeading>
          <InsightTable
            label={`Spend ${headings[by].toLowerCase()}`}
            headings={[headings[by].slice(3), "Cost", "Tokens"]}
            empty={
              spend[by].rows.length === 0
                ? "Nothing measured in this window."
                : null
            }
          >
            {spend[by].rows.map((row) => (
              <tr key={row.key} data-slot="spend-row">
                <td>{row.label}</td>
                <td>{usdLabel(row.costUsd) ?? "—"}</td>
                <td>{tokensLabel(totalTokens(row.tokens))}</td>
              </tr>
            ))}
          </InsightTable>
        </div>
      ))}
    </InsightSection>
  );
}
