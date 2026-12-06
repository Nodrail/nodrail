// A run's steps as decision reporting sends them to `POST /runtime/steps`:
// what the hook read, never what the agent wrote. A finished step carries
// its receipt's reading, with free text only as `checkedReceipt` allows.
import type { QueuedStep } from "./decision-report.ts";
import type { StepReport } from "./local-hook.ts";
import { hasContracts, type PolicyDocument } from "./policies.ts";
import { withKeys, type KeyValues } from "./keys.ts";
import type { RunEvent } from "./runs.ts";
import { checkedReceipt } from "./shapes/receipt.ts";

type Finished = Extract<RunEvent, { type: "step.finished" }>;

/** A finish as a fixed receipt is sent: verdict, findings and usage. */
const readingOf = (event: Finished) => ({
  verdict: event.verdict,
  findings: event.findings,
  usage: event.usage,
});

/**
 * What a finished step's receipt sends, read here and never as written: a
 * declared receipt as the hook checked it, with free text only when the
 * project shares it (`checkedReceipt`); a fixed one as its verdict,
 * findings and usage, so its `reason`, `lesson` and other notes stay in the
 * local ledger. Nothing when the step ended without a receipt.
 */
function sentReceipt(
  event: Finished,
  document: PolicyDocument,
  shareText: boolean,
) {
  const contract = hasContracts(document)
    ? document.receipts[event.agent]
    : undefined;
  if (event.receipt && contract)
    return {
      checked: checkedReceipt(event.receipt, contract.shape, shareText),
    };
  const said =
    event.verdict !== null ||
    event.findings.length > 0 ||
    Object.keys(event.usage).length > 0;
  return said ? readingOf(event) : null;
}

/**
 * A step starting or finishing, as `/runtime/steps` takes it, with the form
 * an older control plane takes when it differs; null for any other event.
 */
export function stepItem(
  run: string,
  event: RunEvent,
  input: {
    policyDigest: string | null;
    document: PolicyDocument;
    /** The project shares receipt text marked `share: cloud`. */
    shareText: boolean;
    /** The run's keys that may leave the machine. */
    keys?: Readonly<KeyValues> | null;
  },
  details?: StepReport,
): Pick<QueuedStep, "item" | "fallback"> | null {
  if (event.type !== "step.started" && event.type !== "step.finished")
    return null;
  const item = {
    run: withKeys({ key: run }, input.keys),
    agent: event.agent,
    ...(input.policyDigest ? { policy_digest: input.policyDigest } : {}),
    step: { id: event.step, agent: event.agent },
  };
  if (event.type === "step.started")
    return { item: { ...item, event: "started" } };
  const receipt = sentReceipt(event, input.document, input.shareText);
  const finished = { ...item, event: "finished", via: details?.via };
  return {
    item: { ...finished, ...(receipt ? { receipt } : {}) },
    // A control plane older than checked receipts takes the reading as it
    // takes a fixed one's: verdict, findings and usage, never text.
    ...(receipt && "checked" in receipt
      ? { fallback: { ...finished, receipt: readingOf(event) } }
      : {}),
  };
}
