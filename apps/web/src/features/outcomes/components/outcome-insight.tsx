import {
  type OutcomeInsightsDto,
  type OutcomeRange,
  type OutcomeTotalsDto,
  type PrOutcomeListDto,
} from "@/contracts/v1/outcomes";
import { MEASURED_USAGE_LABEL } from "@/contracts/v1/usage";
import { breakdownHeading } from "@/features/reports/breakdowns";
import {
  Figures,
  InsightSection,
  InsightTable,
  SubHeading,
} from "@/features/reports/components/insight-parts";
import { usdLabel } from "@/features/usage/presentation";
import { timeAgo } from "@/lib/time";
import {
  countOfLabel,
  outcomeState,
  percentLabel,
  prLabel,
} from "../presentation";

const rangeWords: Record<OutcomeRange, string> = {
  "7d": "the last 7 days",
  "30d": "the last 30 days",
  "90d": "the last 90 days",
};

/** The most recent merges listed under the figures. */
const RECENT = 10;

const NONE = "No merged PRs arrived from CI in this window.";

const TRUNCATED =
  "More PRs merged in this window than one read counts: these figures and the tables below cover the newest of them.";

/** The window's runs and merged PRs added up, as one row of figures. */
function OutcomeFigures({ all }: { all: OutcomeTotalsDto }) {
  const empty = all.merged === 0;
  const shown = (value: string) => (empty ? null : value);
  return (
    <Figures
      figures={[
        {
          label: "Merge rate",
          value: all.runs === 0 ? null : percentLabel(all.mergeRate),
          hint:
            all.runs === 0
              ? "No measured run in this window."
              : `Of ${all.runs} ${all.runs === 1 ? "run" : "runs"} with measured usage`,
        },
        { label: "Merged PRs", value: shown(String(all.merged)) },
        {
          label: "Merged unmodified",
          value: shown(countOfLabel(all.mergedUnmodified, all.merged)),
        },
        {
          label: "Reverted",
          value: shown(countOfLabel(all.reverted, all.merged)),
        },
        { label: "Churn", value: shown(percentLabel(all.churnRate)) },
        {
          label: "Cost per merged PR",
          value: shown(usdLabel(all.costPerMergedUsd) ?? "—"),
          hint: empty ? NONE : undefined,
        },
        {
          label: "Cost per surviving PR",
          value: shown(usdLabel(all.costPerSurvivingUsd) ?? "—"),
          hint:
            !empty && all.surviving === 0
              ? "None has survived its churn window yet."
              : undefined,
        },
      ]}
    />
  );
}

/** The latest merges, each with where it stands and what it cost. */
function RecentMerges({ outcomes }: { outcomes: PrOutcomeListDto }) {
  return (
    <InsightTable
      label="Recent merged pull requests"
      headings={["Pull request", "Branch", "Merged", "Now", "Cost"]}
      empty={outcomes.outcomes.length === 0 ? NONE : null}
    >
      {outcomes.outcomes.slice(0, RECENT).map((o) => (
        <tr key={prLabel(o)} data-slot="outcome-row">
          <td>{prLabel(o)}</td>
          <td>
            <code>{o.headBranch}</code>
          </td>
          <td>{timeAgo(o.mergedAt)}</td>
          <td>{outcomeState(o)}</td>
          <td>{usdLabel(o.costUsd) ?? "—"}</td>
        </tr>
      ))}
    </InsightTable>
  );
}

/** One breakdown's rows: rates and cost per merged and surviving PR. */
function BreakdownTable({
  by,
  insight,
  none,
}: {
  by: string;
  insight: OutcomeInsightsDto;
  none: string | null;
}) {
  const heading = breakdownHeading(by);
  return (
    <InsightTable
      label={`PR outcomes ${heading.toLowerCase()}`}
      headings={[
        heading.slice(3),
        "Runs",
        "Merge rate",
        "Merged",
        "Unmodified",
        "Reverted",
        "Churn",
        "Cost per merged",
        "Cost per surviving",
      ]}
      empty={
        insight.rows.length === 0
          ? (none ?? "No merged PRs to break down this way.")
          : null
      }
    >
      {insight.rows.map((row) => (
        <tr key={row.key} data-slot="outcome-insight-row">
          <td>{row.label}</td>
          <td>{row.runs}</td>
          <td>{percentLabel(row.mergeRate)}</td>
          <td>{row.merged}</td>
          <td>{countOfLabel(row.mergedUnmodified, row.merged)}</td>
          <td>{countOfLabel(row.reverted, row.merged)}</td>
          <td>{percentLabel(row.churnRate)}</td>
          <td>{usdLabel(row.costPerMergedUsd) ?? "—"}</td>
          <td>{usdLabel(row.costPerSurvivingUsd) ?? "—"}</td>
        </tr>
      ))}
    </InsightTable>
  );
}

/**
 * Cost per merged PR that survives: how many runs merged a PR, what agent
 * work merged in the window,
 * how much of it landed as written, was reverted or changed again soon
 * after, and what each surviving PR cost, by agent, person, repo, model
 * and each key the environment shares.
 */
export function OutcomeInsight({
  insights,
  outcomes,
  range,
}: {
  /** By breakdown (`agent`, …, `key.<name>`), in the order shown. */
  insights: { agent: OutcomeInsightsDto } & Record<string, OutcomeInsightsDto>;
  outcomes: PrOutcomeListDto;
  range: OutcomeRange;
}) {
  const none = outcomes.outcomes.length === 0 ? NONE : null;
  // Every breakdown counts the same PRs and runs: their totals are one.
  const { totals, truncated } = insights.agent;
  return (
    <InsightSection
      question="Which agent work survives?"
      description={`Merged pull requests over ${rangeWords[range]}, as CI counted them with git, and their cost (${MEASURED_USAGE_LABEL}). The merge rate is the share of runs with measured usage, off a default branch, whose branch merged a PR. A PR survives when it isn't reverted and at most half its added lines change again within its churn window.`}
    >
      {truncated ? (
        <p className="mb-3 text-xs text-muted-foreground">{TRUNCATED}</p>
      ) : null}
      <OutcomeFigures all={totals} />
      <SubHeading>Recent merges</SubHeading>
      <RecentMerges outcomes={outcomes} />
      {Object.entries(insights).map(([by, insight]) => (
        <div key={by}>
          <SubHeading>{breakdownHeading(by)}</SubHeading>
          <BreakdownTable by={by} insight={insight} none={none} />
        </div>
      ))}
    </InsightSection>
  );
}
