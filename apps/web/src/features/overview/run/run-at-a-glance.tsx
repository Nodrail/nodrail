import { FactList } from "@/components/app/card";
import { StatusBadge } from "@/components/app/status-badge";
import type { RunOverviewDto } from "@/contracts/v1/dashboard";
import { holdLabel } from "@/contracts/v1/glossary";
import { activityLooks, activityText } from "@/features/live/presentation";
import { outcomeState, prLabel } from "@/features/outcomes/presentation";
import { standingStates } from "@/features/policies/components/telemetry-budgets";
import { Count } from "@/features/runs/components/run-list";
import { runStatusOf } from "@/features/runs/components/runs-table";
import { stoppedBy } from "@/features/stops/stop-words";
import { usageLabel } from "@/features/usage/presentation";
import { plural } from "@/lib/text";
import { timeAgo } from "@/lib/time";

const SEVERITY = { ok: 0, lever: 1, exhausted: 2 } as const;

/** The budget furthest along, in words: "Run spend: used up". */
export function budgetsText(budgets: RunOverviewDto["budgets"]) {
  if (!budgets.length) return null;
  const worst = budgets.reduce((a, b) =>
    SEVERITY[b.state] > SEVERITY[a.state] ? b : a,
  );
  if (worst.state === "ok")
    return `${plural(budgets.length, "budget")}, all within`;
  return `${worst.name}: ${standingStates[worst.state].text.toLowerCase()}`;
}

/** What the run's loop guards did: "2 calls denied · stopped the run". */
export function guardsText(guards: RunOverviewDto["guards"]) {
  if (!guards.length) return "None fired";
  const denied = guards.filter((guard) => guard.kind === "denied").length;
  const stops = guards.length - denied;
  return [
    ...(denied ? [`${plural(denied, "call")} denied`] : []),
    ...(stops
      ? [`stopped the run ${stops === 1 ? "once" : `${stops} times`}`]
      : []),
  ].join(" · ");
}

/**
 * The run at a glance, everything its page says further down in one line
 * each: how it stands, what it cost and on which models, its budgets, loop
 * guards, live sessions, overlaps and pull request, and its counts.
 */
export function RunAtAGlance({ run }: { run: RunOverviewDto }) {
  const status = runStatusOf(run);
  const models = (run.usage?.byModel ?? []).flatMap((row) =>
    row.model ? [row.model] : [],
  );
  return (
    <section aria-label="The run at a glance" data-slot="run-at-a-glance">
      <FactList
        facts={[
          {
            label: "State",
            value: (
              <>
                <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
                {run.stop ? ` by ${stoppedBy(run.stop)}` : null}
                {!run.stop && run.holding
                  ? ` · ${holdLabel(run.holding.kind, run.holding.name)}`
                  : null}
              </>
            ),
          },
          {
            label: "Cost (measured)",
            value: run.usage ? usageLabel(run.usage) : "No telemetry yet",
          },
          {
            label: models.length === 1 ? "Model" : "Models",
            value: models.length ? models.join(", ") : "—",
          },
          { label: "Budgets", value: budgetsText(run.budgets) ?? "—" },
          { label: "Loop guards", value: guardsText(run.guards) },
          {
            label: "Live",
            value: run.active ? (
              <>
                <StatusBadge tone={activityLooks(run.active).tone}>
                  {activityLooks(run.active).label}
                </StatusBadge>{" "}
                {activityText(run.active)}
              </>
            ) : (
              "No session now"
            ),
          },
          {
            label: "Overlaps",
            value: run.overlaps.length
              ? `${plural(run.overlaps.length, "run")} changed the same files`
              : "None",
          },
          {
            label: "Pull request",
            value: run.outcome
              ? `${prLabel(run.outcome)} · ${outcomeState(run.outcome)}`
              : "Not merged yet",
          },
          { label: "Steps", value: <Count value={run.steps} /> },
          { label: "Actions", value: <Count value={run.actions} /> },
          {
            label: "Stopped by a gate or budget",
            value: <Count value={run.held} />,
          },
          { label: "Last activity", value: timeAgo(run.lastActivityAt) },
        ]}
      />
    </section>
  );
}
