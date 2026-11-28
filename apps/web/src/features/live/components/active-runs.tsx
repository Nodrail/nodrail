import { EmptyState } from "@/components/app/card";
import {
  DataTable,
  DataTitle,
  DataTitleLink,
  ListSummary,
} from "@/components/app/data-table";
import { StatusBadge } from "@/components/app/status-badge";
import { cardTitle } from "@/components/app/styles";
import type {
  ActiveRunDto,
  ActiveRunsDto,
  RunConflictDto,
} from "@/contracts/v1/coordination";
import { activityLooks, activityText, runLabel } from "../presentation";

function RunCell({ run, base }: { run: ActiveRunDto; base: string }) {
  const label = runLabel(run.run);
  return run.runId ? (
    <DataTitleLink href={`${base}/activity/runs/${run.runId}`}>
      {label}
    </DataTitleLink>
  ) : (
    <DataTitle>{label}</DataTitle>
  );
}

function RunRow({ run, base }: { run: ActiveRunDto; base: string }) {
  const looks = activityLooks(run.activity);
  return (
    <tr data-slot="active-run">
      <td>
        <RunCell run={run} base={base} />
        <small>
          {[run.project, run.person].filter(Boolean).join(" · ") ||
            "Project and person unknown"}
        </small>
      </td>
      <td>
        <StatusBadge tone={looks.tone}>{looks.label}</StatusBadge>
        <small>{activityText(run.activity)}</small>
      </td>
      <td>
        {run.overlaps === 0 ? (
          "None"
        ) : (
          <StatusBadge tone="warning">
            {run.overlaps} run{run.overlaps === 1 ? "" : "s"}
          </StatusBadge>
        )}
      </td>
    </tr>
  );
}

function Conflicts({ conflicts }: { conflicts: RunConflictDto[] }) {
  if (conflicts.length === 0)
    return (
      <p className="mb-6 text-sm text-muted-foreground">
        No two active runs touched the same file.
      </p>
    );
  return (
    <ul aria-label="Conflicts" className="mb-6 grid gap-1 text-sm">
      {conflicts.map(({ runs: [a, b], paths }) => (
        <li key={`${a}\u0000${b}`} data-slot="run-conflict">
          <strong>{runLabel(a)}</strong> and <strong>{runLabel(b)}</strong>{" "}
          changed {paths} of the same file{paths === 1 ? "" : "s"}
        </li>
      ))}
    </ul>
  );
}

/**
 * The runs working now: their sessions, whether each is idle, which ones
 * touched the same files (known only by digest, never by path), and the
 * order to merge them in so each merge disturbs the fewest others.
 */
export function ActiveRuns({
  active,
  base,
}: {
  active: ActiveRunsDto;
  base: string;
}) {
  if (active.runs.length === 0)
    return (
      <EmptyState title="No active runs">
        A run is active while a connected session works in it: the hook&apos;s
        session start and every tool call keep it here for 10 minutes.
      </EmptyState>
    );
  return (
    <>
      <ListSummary data-tour="live-runs">
        {active.runs.length} active run{active.runs.length === 1 ? "" : "s"}.
        Files are compared by their sha256 digests; no path leaves a machine.
      </ListSummary>
      <DataTable aria-label="Active runs" className="mb-6">
        <thead>
          <tr>
            <th scope="col">Run</th>
            <th scope="col">Activity</th>
            <th scope="col">Overlaps</th>
          </tr>
        </thead>
        <tbody>
          {active.runs.map((run) => (
            <RunRow key={run.run} run={run} base={base} />
          ))}
        </tbody>
      </DataTable>
      <h2 className={cardTitle}>Conflicts</h2>
      <Conflicts conflicts={active.conflicts} />
      <h2 className={cardTitle}>Suggested merge order</h2>
      <p className="mb-2 text-xs text-muted-foreground">
        Fewest overlaps first, then the oldest.
      </p>
      <ol
        aria-label="Suggested merge order"
        className="grid list-decimal gap-1 pl-5 text-sm"
      >
        {active.mergeOrder.map((run) => (
          <li key={run}>{runLabel(run)}</li>
        ))}
      </ol>
    </>
  );
}
