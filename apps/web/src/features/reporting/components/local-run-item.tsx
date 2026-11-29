import { ExchangeList } from "@/features/contracts/components/exchange-list";
import {
  reportedReceiptLabels,
  shortDigest,
} from "@/features/contracts/presentation";
import { DataTitle } from "@/components/app/data-table";
import { LOCAL_SOURCE_LABEL, type LocalRunDto } from "@/contracts/v1/reporting";
import {
  MEASURED_USAGE_LABEL,
  REPORTED_USAGE_LABEL,
} from "@/contracts/v1/usage";
import { reportedLabel, usageLabel } from "@/features/usage/presentation";
import { outcomeLine } from "@/features/outcomes/presentation";
import { timeAgo } from "@/lib/time";

function stepText(step: LocalRunDto["steps"][number]) {
  if (!step.finishedAt) return "Not finished, or not reported";
  const verdict = step.verdict
    ? `verdict ${step.verdict}`
    : "no verdict reported";
  const findings = step.findings === null ? "" : `, ${step.findings} findings`;
  const spent = reportedLabel(step.usd, step.tokens);
  const usage = spent
    ? `, ${spent} (${REPORTED_USAGE_LABEL.toLowerCase()})`
    : "";
  return `${verdict}${findings}${usage}`;
}

/** One local run: its steps, and what its sessions measured. */
export function RunItem({ run }: { run: LocalRunDto }) {
  return (
    <li data-slot="local-run" className="rounded-md border p-3">
      <DataTitle>
        {run.project} · {run.host}
      </DataTitle>
      <small className="block text-muted-foreground">
        {run.machine ? `Machine ${run.machine.slice(0, 8)}` : "Machine unknown"}
        {run.projectBound ? "" : " · unbound: no project id"}
      </small>
      <small className="block text-muted-foreground">
        {LOCAL_SOURCE_LABEL} · {run.mine ? "you" : run.person} · last reported{" "}
        {timeAgo(run.lastAt)} · {run.actions.allowed} allowed,{" "}
        {run.actions.denied} denied locally
      </small>
      <small
        data-slot="local-run-usage"
        className="block text-muted-foreground"
      >
        {run.usage
          ? `${MEASURED_USAGE_LABEL}: ${usageLabel(run.usage)}`
          : `${MEASURED_USAGE_LABEL}: none received for this run's sessions`}
      </small>
      {run.outcome ? (
        <small
          data-slot="local-run-outcome"
          className="block text-muted-foreground"
        >
          {outcomeLine(run.outcome)}
        </small>
      ) : null}
      <ul className="mt-2 grid gap-1 text-sm">
        {run.steps.length === 0 ? <li>No steps reported.</li> : null}
        {run.steps.map((step) => (
          <li key={step.step}>
            <strong>{step.agent}</strong>: {stepText(step)}
            <ExchangeList
              events={[
                ...step.exchanges,
                ...(step.receipt ? [step.receipt] : []),
              ]}
            />
            {!step.receipt && step.receiptState && step.receiptContract ? (
              <small
                data-slot="reported-receipt"
                data-state={step.receiptState}
                className="block text-muted-foreground"
              >
                Receipt: {reportedReceiptLabels[step.receiptState]} · contract{" "}
                <code>{shortDigest(step.receiptContract)}</code>
              </small>
            ) : null}
          </li>
        ))}
      </ul>
    </li>
  );
}
