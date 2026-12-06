import Link from "next/link";
import type { ReactNode } from "react";
import { focusRing } from "@/components/app/styles";
import { StatusBadge } from "@/components/app/status-badge";
import type { Tone } from "@/components/app/tones";
import { SectionHeading } from "@/components/app/section-heading";
import type {
  OverviewDashboardDto,
  StoppedRunDto,
  StuckRunDto,
} from "@/contracts/v1/dashboard";
import type { RunConflictDto } from "@/contracts/v1/coordination";
import { MEASURED_USAGE_LABEL } from "@/contracts/v1/usage";
import { runLabel } from "@/features/live/presentation";
import { runPath } from "@/features/runs/presentation";
import { stoppedBy } from "@/features/stops/stop-words";
import {
  estimatedNote,
  tokensLabel,
  totalTokens,
  usdLabel,
} from "@/features/usage/presentation";
import { plural } from "@/lib/text";
import { timeAgo } from "@/lib/time";
import { cn } from "@/lib/utils";
import { Figure, TileLabel, linkedTileClass } from "./section";

// One console (M6): what the agents are doing and costing, at a glance.
// Each tile leads to the page its figure comes from; the lists below name
// the runs that need a look.

const detailClass = "mt-1.5 text-xs leading-normal text-muted-foreground";

function Tile({
  href,
  tile,
  label,
  value,
  badge,
  children,
}: {
  href: string;
  /** Names the tile for tests and the page tour. */
  tile: string;
  label: string;
  value: string;
  badge?: { tone: Tone; text: string } | null;
  children: ReactNode;
}) {
  return (
    <Link
      href={href}
      data-slot="dashboard-tile"
      data-tile={tile}
      className={linkedTileClass}
    >
      <span className="flex items-center justify-between gap-2">
        <TileLabel>{label}</TileLabel>
        {badge ? (
          <StatusBadge tone={badge.tone}>{badge.text}</StatusBadge>
        ) : null}
      </span>
      <Figure value={value} />
      <span className={detailClass}>{children}</span>
    </Link>
  );
}

const attention = (count: number, text: string) =>
  count > 0 ? { tone: "warning" as const, text } : null;

/** Why a run is stuck, in a few words. */
export function stuckText(run: StuckRunDto) {
  const why = run.reasons.map((reason) =>
    reason === "idle"
      ? "idle"
      : `loop guard ${run.guard ?? "a guard"} denied a call`,
  );
  return why.join(" · ");
}

const runLink = cn(
  "min-w-0 truncate rounded-sm font-mono text-xs font-semibold text-foreground hover:underline",
  focusRing,
);

/** A run by name: a link to its page when it is a connected run. */
function RunName({
  base,
  run,
}: {
  base: string;
  run: StuckRunDto | StoppedRunDto;
}) {
  return run.runId ? (
    <Link href={runPath(base, run.runId)} title={run.run} className={runLink}>
      {runLabel(run.run)}
    </Link>
  ) : (
    <span title={run.run} className={cn(runLink, "hover:no-underline")}>
      {runLabel(run.run)}
    </span>
  );
}

function RunList<T extends { run: string }>({
  title,
  slot,
  items,
  total,
  children,
}: {
  title: string;
  slot: string;
  items: T[];
  total: number;
  children: (item: T) => ReactNode;
}) {
  if (!items.length) return null;
  const more = total - items.length;
  return (
    <section aria-label={title} data-slot={slot} className="min-w-0">
      <SectionHeading as="h3" title={title} />
      <ul className="stagger grid gap-1.5">
        {items.map((item, at) => (
          <li
            key={`${item.run}-${at}`}
            data-slot={`${slot}-item`}
            className="flex items-baseline gap-2 text-ui"
          >
            {children(item)}
          </li>
        ))}
      </ul>
      {more > 0 ? (
        <p className={detailClass}>and {plural(more, "more run")}</p>
      ) : null}
    </section>
  );
}

const Muted = ({ children }: { children: ReactNode }) => (
  <span className="min-w-0 truncate text-muted-foreground">{children}</span>
);

const When = ({ at }: { at: string | null }) =>
  at ? (
    <time
      dateTime={at}
      suppressHydrationWarning
      className="ml-auto shrink-0 text-xs text-muted-foreground"
    >
      {timeAgo(at)}
    </time>
  ) : null;

const conflictKey = (conflict: RunConflictDto) => conflict.runs.join(" & ");

type Props = { base: string; dashboard: OverviewDashboardDto };

/** The figures, each a tile leading to the page it comes from. */
function DashboardTiles({ base, dashboard }: Props) {
  const { spendToday, costPerSurvivingPr, activeRuns } = dashboard;
  const { stuckRuns, stoppedRuns, conflicts } = dashboard;
  const live = `${base}/activity?view=live`;
  const tokens = totalTokens(spendToday.tokens);
  const estimated = estimatedNote(spendToday);
  return (
    <div className="stagger grid grid-cols-[repeat(auto-fit,minmax(min(100%,11rem),1fr))] gap-3 *:min-w-0">
      <Tile
        href={`${base}/insights`}
        tile="spend"
        label="Spend today"
        value={usdLabel(spendToday.costUsd) ?? "—"}
      >
        {tokens > 0 ? `${tokensLabel(tokens)} · ` : ""}
        {estimated ? `${estimated} · ` : ""}
        {MEASURED_USAGE_LABEL}, since midnight UTC.
      </Tile>
      <Tile
        href={`${base}/insights`}
        tile="cost-per-pr"
        label="Cost per surviving PR"
        value={usdLabel(costPerSurvivingPr.costUsd) ?? "—"}
      >
        {costPerSurvivingPr.surviving} of{" "}
        {plural(costPerSurvivingPr.merged, "merged PR")} survived in the last 30
        days.
      </Tile>
      <Tile
        href={live}
        tile="active"
        label="Active runs"
        value={String(activeRuns.total)}
      >
        {activeRuns.total
          ? `${activeRuns.idle} idle now.`
          : "No session is working now."}
      </Tile>
      <Tile
        href={live}
        tile="stuck"
        label="Stuck runs"
        value={String(stuckRuns.total)}
        badge={attention(stuckRuns.total, "Needs a look")}
      >
        Idle, or a loop guard denied a call in the last hour.
      </Tile>
      <Tile
        href={`${base}/activity?view=runs`}
        tile="stopped"
        label="Stopped runs"
        value={String(stoppedRuns.total)}
        badge={
          stoppedRuns.total ? { tone: "danger", text: "Calls denied" } : null
        }
      >
        Every call is denied until a person resumes the run.
      </Tile>
      <Tile
        href={live}
        tile="conflicts"
        label="Conflicts"
        value={String(conflicts.length)}
        badge={attention(conflicts.length, "Overlapping")}
      >
        Pairs of active runs that changed the same files.
      </Tile>
    </div>
  );
}

/** The runs that need a look: stuck, stopped, and pairs that overlap. */
function DashboardLists({ base, dashboard }: Props) {
  const { stuckRuns, stoppedRuns, conflicts } = dashboard;
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,18rem),1fr))] gap-5 empty:hidden">
      <RunList
        title="Stuck runs"
        slot="stuck-runs"
        items={stuckRuns.runs}
        total={stuckRuns.total}
      >
        {(run) => (
          <>
            <RunName base={base} run={run} />
            <Muted>{stuckText(run)}</Muted>
            <When at={run.since} />
          </>
        )}
      </RunList>
      <RunList
        title="Stopped runs"
        slot="stopped-runs"
        items={stoppedRuns.runs}
        total={stoppedRuns.total}
      >
        {(run) => (
          <>
            <RunName base={base} run={run} />
            <Muted>
              by {stoppedBy(run.stop)}: {run.stop.reason}
            </Muted>
            <When at={run.stop.at} />
          </>
        )}
      </RunList>
      <RunList
        title="Conflicts"
        slot="conflicts"
        items={conflicts.map((conflict) => ({
          ...conflict,
          run: conflictKey(conflict),
        }))}
        total={conflicts.length}
      >
        {(conflict) => (
          <>
            <span className="min-w-0 truncate font-mono text-xs font-semibold">
              {conflict.runs.map(runLabel).join(" and ")}
            </span>
            <Muted>{plural(conflict.paths, "shared file")}</Muted>
          </>
        )}
      </RunList>
    </div>
  );
}

/**
 * The overview's dashboard: spend today, cost per surviving PR, active,
 * stuck and stopped runs and conflicts, then the runs that need a look.
 */
export function OverviewDashboard(props: Props) {
  return (
    <div className="grid gap-4" data-slot="overview-dashboard">
      <DashboardTiles {...props} />
      <DashboardLists {...props} />
    </div>
  );
}
