import { Card, FactList } from "@/components/app/card";
import { DataEmpty } from "@/components/app/data-table";
import type { PrOutcomeDto } from "@/contracts/v1/outcomes";
import { MEASURED_USAGE_LABEL } from "@/contracts/v1/usage";
import { usdLabel } from "@/features/usage/presentation";
import { formatUtc } from "@/lib/time";
import { churnLabel, outcomeState, prLabel } from "../presentation";

/**
 * The pull request the run's branch was merged as: merged unmodified or
 * not, reverted, how much of it changed again, and what it cost as the
 * agents' telemetry measured it. Counts only; CI computed them with git.
 */
export function RunOutcomePanel({ outcome }: { outcome: PrOutcomeDto | null }) {
  return (
    <section aria-label="Pull request outcome" data-slot="run-outcome-panel">
      <Card
        title="Pull request"
        description="What happened to the work after it merged, as your CI computed it with git."
      >
        {outcome ? (
          <FactList
            facts={[
              { label: "Pull request", value: prLabel(outcome) },
              { label: "Merged", value: formatUtc(outcome.mergedAt) },
              {
                label: "Merged as written",
                value: outcome.mergedUnmodified
                  ? "Yes, unmodified"
                  : "No, changed while merging",
              },
              { label: "Now", value: outcomeState(outcome) },
              { label: "Churn", value: churnLabel(outcome) },
              {
                label: `Cost (${MEASURED_USAGE_LABEL})`,
                value: usdLabel(outcome.costUsd) ?? "Not measured",
              },
            ]}
          />
        ) : (
          <DataEmpty>
            No merged pull request from this run&apos;s branch yet. They arrive
            from CI with <code>nodrail outcome submit</code>.
          </DataEmpty>
        )}
      </Card>
    </section>
  );
}
