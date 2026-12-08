import Link from "next/link";
import { Card, FactList } from "@/components/app/card";
import { StatusBadge } from "@/components/app/status-badge";
import type {
  AttemptInputDto,
  RunAttemptDto,
  RunJobDto,
} from "@/contracts/v1/job-runs";
import { formatUtc } from "@/lib/time";
import {
  attemptOutcome,
  jobRunnerLabels,
  outcomeBasisLabels,
  jobTriggerLabels,
  runPath,
} from "../presentation";
import { RunEntry, RunEntryTitle, RunList } from "./run-list";

/** "Attempt 2 of invocation 3f0c9a1b": which `nodrail job run`, which try. */
const attemptName = (attempt: RunAttemptDto) =>
  `Attempt ${attempt.attempt} · ${attempt.invocation}`;

const plural = (count: number) => `${count} step${count === 1 ? "" : "s"}`;

/**
 * "Read: 12 steps from query lessons": what one input gave the attempt's
 * brief, and each step it showed, linked to its run when it is one here.
 */
function InputRead({ input, base }: { input: AttemptInputDto; base: string }) {
  return (
    <li data-slot="run-attempt-input">
      <small>
        Read: {plural(input.count)} from query {input.query}
        {input.source === "local" ? " (on the machine that ran it)" : ""}
      </small>
      {input.steps.length ? (
        <small className="flex flex-wrap gap-x-2">
          {input.steps.map((step, index) =>
            step.runId ? (
              <Link
                key={`${index}-${step.step}`}
                data-slot="run-attempt-input-step"
                className="underline underline-offset-4"
                href={runPath(base, step.runId)}
              >
                {step.step}
              </Link>
            ) : (
              <span key={`${index}-${step.step}`}>{step.step}</span>
            ),
          )}
        </small>
      ) : null}
    </li>
  );
}

/** One attempt: how it stands, its exit code, when, where, and its GitHub run. */
function Attempt({ attempt, base }: { attempt: RunAttemptDto; base: string }) {
  const standing = attemptOutcome(attempt.outcome);
  const when = attempt.startedAt ?? attempt.finishedAt;
  return (
    <RunEntry data-slot="run-attempt">
      <RunEntryTitle>
        <span>{attemptName(attempt)}</span>
        <StatusBadge tone={standing.tone}>{standing.label}</StatusBadge>
        {attempt.exitCode !== null ? (
          <small data-slot="run-attempt-exit">
            exit code {attempt.exitCode}
          </small>
        ) : null}
      </RunEntryTitle>
      {attempt.outcomeBasis && attempt.outcomeBasis !== "runner" ? (
        <small data-slot="run-attempt-basis">
          {standing.label} {outcomeBasisLabels[attempt.outcomeBasis]}
        </small>
      ) : null}
      <small>
        {jobRunnerLabels[attempt.runner]} · {jobTriggerLabels[attempt.trigger]}
        {when ? (
          <>
            {" · "}
            {attempt.startedAt ? "started " : "ended "}
            <time dateTime={when}>{formatUtc(when)}</time>
          </>
        ) : null}
        {attempt.startedAt && attempt.finishedAt ? (
          <>
            {", ended "}
            <time dateTime={attempt.finishedAt}>
              {formatUtc(attempt.finishedAt)}
            </time>
          </>
        ) : null}
      </small>
      {attempt.inputs.length ? (
        <ul aria-label="Inputs read">
          {attempt.inputs.map((input) => (
            <InputRead key={input.name} input={input} base={base} />
          ))}
        </ul>
      ) : null}
      {attempt.github ? (
        <small>
          <a
            data-slot="run-attempt-github"
            className="underline underline-offset-4"
            href={attempt.github.url}
            rel="noreferrer"
          >
            GitHub Actions run {attempt.github.runId} (attempt{" "}
            {attempt.github.runAttempt}) in {attempt.github.repository}
          </a>
        </small>
      ) : null}
    </RunEntry>
  );
}

/**
 * The declared job a run is: what started it, how its newest attempt
 * stands, and each attempt with its outcome, exit code, GitHub run and
 * what its inputs read. Only what its runner reported: never the brief,
 * the event or an input's values.
 */
export function RunJobPanel({
  job,
  base,
}: {
  job: RunJobDto | null;
  /** The environment's path, which input steps link to runs under. */
  base: string;
}) {
  if (!job) return null;
  const standing = attemptOutcome(job.outcome);
  return (
    <section aria-label="Job" data-slot="run-job-panel">
      <Card
        title={`Job ${job.name}`}
        description="Each attempt as nodrail job run reported it: when it started and ended, and how. Its brief and event stay where it ran."
      >
        <FactList
          facts={[
            { label: "Started by", value: jobTriggerLabels[job.trigger] },
            {
              label: "Now",
              value: (
                <StatusBadge tone={standing.tone}>{standing.label}</StatusBadge>
              ),
            },
          ]}
        />
        <RunList as="ul" aria-label="Attempts" className="mt-4">
          {job.attempts.map((attempt) => (
            <Attempt
              key={`${attempt.invocation}-${attempt.attempt}`}
              attempt={attempt}
              base={base}
            />
          ))}
        </RunList>
      </Card>
    </section>
  );
}
