import Link from "next/link";
import type { Tone } from "@/components/app/tones";
import { activityHref, clearedQuery } from "@/features/activity/filters";
import { StatusBadge } from "@/components/app/status-badge";
import type { RunStatus, RunSummaryDto } from "@/contracts/v1/runs";
import { plural } from "@/lib/text";
import { timeAgo } from "@/lib/time";
import { holdLabel, outcomeLabels } from "@/contracts/v1/glossary";
import {
  attemptOutcome,
  jobOutcomeLabels,
  reportTone,
  runPath,
} from "../presentation";
import {
  DataActionsCell,
  DataActionsHeading,
  DataTable,
  DataTitleLink,
} from "@/components/app/data-table";
import { RowActions } from "@/components/app/row-actions";
import { UsageCell } from "@/features/usage/components/usage-cell";
import { stoppedBy } from "@/features/stops/stop-words";
import { runStopConfirm } from "@/features/stops/run-stop-confirm";

/** How a run stands, in words and tone; shared with Overview. */
export const runStatuses: Record<RunStatus, { tone: Tone; label: string }> = {
  held: { tone: "warning", label: outcomeLabels.held },
  running: { tone: "neutral", label: "Step in progress" },
  idle: { tone: "neutral", label: "Idle" },
  ...jobOutcomeLabels,
};

/** Each step agent with its steps: "dev 2 · qa 2". */
function StepsCell({ run }: { run: RunSummaryDto }) {
  return (
    <td>
      {run.agents.length
        ? run.agents
            .map(({ agent, steps }) => (steps ? `${agent} ${steps}` : agent))
            .join(" · ")
        : "No steps reported"}
      <small>
        {plural(run.steps, "step")} · {plural(run.actions, "action")}
      </small>
    </td>
  );
}

/**
 * What each agent's latest step said, a failing verdict in red; a verdict is
 * the agent's own word.
 */
function VerdictsCell({ run }: { run: RunSummaryDto }) {
  const steppers = run.agents.filter(({ steps }) => steps > 0);
  if (!steppers.length) return <td data-blank>—</td>;
  return (
    <td>
      <span className="flex flex-wrap gap-x-2.5 gap-y-1">
        {steppers.map(({ agent, verdict, finished }) => (
          <span
            key={agent}
            data-slot="run-verdict"
            className="whitespace-nowrap"
          >
            {agent}:{" "}
            <StatusBadge tone={reportTone(finished, verdict)}>
              {finished ? (verdict ?? "no verdict") : "working"}
            </StatusBadge>
          </span>
        ))}
      </span>
    </td>
  );
}

/** The run's shared keys, each linking to every run with that value. */
function KeysCell({ run, base }: { run: RunSummaryDto; base: string }) {
  const keys = Object.entries(run.keys);
  if (!keys.length) return <td data-blank>—</td>;
  return (
    <td>
      {keys.map(([name, value]) => (
        <Link
          key={name}
          data-slot="run-key"
          className="mr-2 underline-offset-4 hover:underline"
          href={keyRunsHref(base, name, value)}
          aria-label={`Runs with ${name} ${value}`}
        >
          <code>
            {name} {value}
          </code>
        </Link>
      ))}
    </td>
  );
}

/** Activity's runs with one value of a declared key. */
export const keyRunsHref = (base: string, name: string, value: string) =>
  activityHref(
    `${base}/activity`,
    { ...clearedQuery, keys: { [name]: value } },
    "runs",
  );

/** Activity's runs of one declared job. */
export const jobRunsHref = (base: string, job: string) =>
  activityHref(`${base}/activity`, { ...clearedQuery, job }, "runs");

/**
 * The declared job a run is, linking to its other runs, and how its newest
 * attempt stands, with which attempt it is.
 */
function JobCell({ run, base }: { run: RunSummaryDto; base: string }) {
  const { job } = run;
  if (!job) return <td data-blank>—</td>;
  const newest = job.attempts[0];
  const standing = attemptOutcome(job.outcome);
  return (
    <td>
      <Link
        data-slot="run-job"
        className="underline-offset-4 hover:underline"
        href={jobRunsHref(base, job.name)}
        aria-label={`Runs of job ${job.name}`}
      >
        <code>{job.name}</code>
      </Link>
      <small>
        <StatusBadge tone={standing.tone}>{standing.label}</StatusBadge>
        {newest && newest.attempt > 1 ? ` attempt ${newest.attempt}` : null}
      </small>
    </td>
  );
}

/** Actions a gate or budget denied so far. */
function HeldCell({ run }: { run: RunSummaryDto }) {
  return <td>{run.held ? plural(run.held, "action") : "None"}</td>;
}

/**
 * How a run stands: stopped by a person or a loop guard, else its status;
 * a declared job's run still running says so.
 */
export const runStatusOf = (
  run: Pick<RunSummaryDto, "stop" | "status"> & {
    job?: RunSummaryDto["job"];
  },
) =>
  run.stop
    ? { tone: "danger" as const, label: "Stopped" }
    : run.status === "running" && run.job
      ? { ...runStatuses.running, label: "Job running" }
      : runStatuses[run.status];

/** How the run stands, and the gate or budget holding it, if one is. */
function StatusCell({ run }: { run: RunSummaryDto }) {
  const status = runStatusOf(run);
  return (
    <td>
      <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
      {run.stop ? (
        <small data-slot="run-stopped">by {stoppedBy(run.stop)}</small>
      ) : null}
      {run.holding ? (
        <small data-slot="run-holding">
          {holdLabel(run.holding.kind, run.holding.name)}
        </small>
      ) : null}
    </td>
  );
}

/**
 * Where the runs are, for stopping and resuming them from their rows: only
 * for people who manage agents.
 */
export type RunStops = {
  workspace: string;
  environment: string;
  canManage: boolean;
};

/**
 * Runs, the most recently active first; each opens its timeline, and with
 * `stops`, a person who manages agents stops or resumes one from its row.
 */
export function RunsTable({
  base,
  runs,
  stops,
}: {
  base: string;
  runs: RunSummaryDto[];
  stops?: RunStops;
}) {
  return (
    <DataTable aria-label="Runs" data-tour="activity-table">
      <thead>
        <tr>
          <th scope="col">Run</th>
          <th scope="col">Keys</th>
          <th scope="col">Job</th>
          <th scope="col">Agents and steps</th>
          <th scope="col">Verdicts</th>
          <th scope="col">Stopped actions</th>
          <th scope="col">Measured usage</th>
          <th scope="col">Status</th>
          <th scope="col">Last activity</th>
          <DataActionsHeading />
        </tr>
      </thead>
      <tbody className="stagger">
        {runs.map((run) => (
          <tr key={run.id} data-slot="run-row">
            <td>
              <DataTitleLink href={runPath(base, run.id)}>
                {run.key}
              </DataTitleLink>
              <small>{run.agentKey ?? run.installationName}</small>
            </td>
            <KeysCell run={run} base={base} />
            <JobCell run={run} base={base} />
            <StepsCell run={run} />
            <VerdictsCell run={run} />
            <HeldCell run={run} />
            <UsageCell usage={run.usage} />
            <StatusCell run={run} />
            <td>
              <time dateTime={run.lastActivityAt} suppressHydrationWarning>
                {timeAgo(run.lastActivityAt)}
              </time>
              <small>Started {timeAgo(run.createdAt)}</small>
            </td>
            <DataActionsCell>
              <RowActions
                name={run.key}
                tour="activity-more"
                items={[
                  { label: "Open run", href: runPath(base, run.id) },
                  {
                    label: "See its events",
                    href: `${base}/activity?run=${run.id}`,
                  },
                  "separator",
                  {
                    label: "Copy run ID",
                    copy: run.id,
                    copied: `Copied the ID of ${run.key}.`,
                  },
                  "separator",
                  stops?.canManage
                    ? {
                        label: run.stop ? "Resume run" : "Stop run",
                        destructive: !run.stop,
                        confirm: runStopConfirm({ ...stops, run }),
                      }
                    : null,
                ]}
              />
            </DataActionsCell>
          </tr>
        ))}
      </tbody>
    </DataTable>
  );
}
