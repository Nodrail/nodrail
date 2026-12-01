// A run's steps as decision reporting sends them to `POST /runtime/steps`:
// what the hook read, never what the agent wrote. A finished step carries
// its receipt's reading, with free text only as `checkedReceipt` allows.
import type { StepReport } from "./local-hook.ts";
import { hasContracts, type PolicyDocument } from "./policies.ts";
import type { RunEvent } from "./runs.ts";
import { checkedReceipt } from "./shapes/receipt.ts";

type Finished = Extract<RunEvent, { type: "step.finished" }>;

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
  return said
    ? { verdict: event.verdict, findings: event.findings, usage: event.usage }
    : null;
}

/** A step starting or finishing, as `/runtime/steps` takes it; null for any other event. */
export function stepItem(
  run: string,
  event: RunEvent,
  input: {
    policyDigest: string | null;
    document: PolicyDocument;
    /** The project shares receipt text marked `share: cloud`. */
    shareText: boolean;
  },
  details?: StepReport,
) {
  if (event.type !== "step.started" && event.type !== "step.finished")
    return null;
  const item = {
    run: { key: run },
    agent: event.agent,
    ...(input.policyDigest ? { policy_digest: input.policyDigest } : {}),
    step: { id: event.step, agent: event.agent },
  };
  if (event.type === "step.started") return { ...item, event: "started" };
  const receipt = sentReceipt(event, input.document, input.shareText);
  return {
    ...item,
    event: "finished",
    via: details?.via,
    ...(receipt ? { receipt } : {}),
  };
}
