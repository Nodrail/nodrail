// A run's steps as decision reporting sends them to `POST /runtime/steps`:
// what the hook read, never what the agent wrote. A finished step carries
// its receipt's reading, with only what `checkedReceipt` allows.
import type { QueuedStep } from "./decision-report.ts";
import type { StepReport } from "./local-hook.ts";
import { hasContracts, type PolicyDocument } from "./policies.ts";
import { withKeys, type KeyValues } from "./keys.ts";
import type { RunEvent } from "./runs.ts";
import { checkedReceipt } from "./shapes/receipt.ts";
import { roleShared } from "./shapes/share.ts";
import type { ResolvedShape } from "./shapes/types.ts";

type Finished = Extract<RunEvent, { type: "step.finished" }>;

/**
 * A finish as a fixed receipt is sent: verdict, findings and usage, each
 * only when the contract, if any, shares its role's property.
 */
const readingOf = (event: Finished, shape?: ResolvedShape) => ({
  verdict: roleShared(shape, "verdict") ? event.verdict : null,
  findings: roleShared(shape, "findings") ? event.findings : [],
  usage: roleShared(shape, "usage") ? event.usage : {},
});

/**
 * What a finished step's receipt sends, read here and never as written: a
 * declared receipt as the hook checked it, with only what its contract
 * shares (`checkedReceipt`); a fixed one as its verdict, findings and
 * usage. Nothing when the step ended without a receipt.
 */
function sentReceipt(event: Finished, document: PolicyDocument) {
  const contract = hasContracts(document)
    ? document.receipts[event.agent]
    : undefined;
  if (event.receipt && contract)
    return { checked: checkedReceipt(event.receipt, contract.shape) };
  const said =
    event.verdict !== null ||
    event.findings.length > 0 ||
    Object.keys(event.usage).length > 0;
  return said ? readingOf(event) : null;
}

/**
 * A step starting or finishing, as `/runtime/steps` takes it, with a
 * checked receipt's reading for a control plane without `receipt.checked`;
 * null for any other event.
 */
export function stepItem(
  run: string,
  event: RunEvent,
  input: {
    policyDigest: string | null;
    document: PolicyDocument;
    /** The run's keys that may leave the machine. */
    keys?: Readonly<KeyValues> | null;
  },
  details?: StepReport,
): Pick<QueuedStep, "item" | "reading"> | null {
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
  const receipt = sentReceipt(event, input.document);
  const shape = hasContracts(input.document)
    ? input.document.receipts[event.agent]?.shape
    : undefined;
  return {
    item: {
      ...item,
      event: "finished",
      via: details?.via,
      ...(receipt ? { receipt } : {}),
    },
    ...(receipt && "checked" in receipt
      ? { reading: readingOf(event, shape) }
      : {}),
  };
}
