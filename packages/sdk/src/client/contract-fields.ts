// What a call tells Cloud about its declared brief or input (S02, S03), so
// Cloud can read a rule's `where` from the action itself, bound to its
// digest: the started agent's brief as its reporting projection
// (`params.brief`: only `report: true` fields, secret and pii never), and an
// operation's input with every classified field shown as `[classified]`.
// The engine reads both exactly as the local hook does; nothing here judges.
import {
  checkContracts,
  checkedReceipt,
  projectShape,
  projectValue,
  readContractReceipt,
  type BriefContract,
  type CheckedReceipt,
  type InputContract,
  type ReceiptContract,
} from "../shapes/index.ts";
import type { PolicyDocument } from "../engine.ts";
import { parseReceipt } from "../receipts.ts";
import { receiptContract } from "../contract-document.ts";
import type { ToolInput } from "../actions.ts";
import type { ActionDescriptor } from "./protocol.ts";

/**
 * The published brief and input contracts, as a version 3 policy document
 * carries them: briefs by agent, inputs by `<tool>.<operation>`.
 */
export type CallContracts = {
  briefs?: Record<string, BriefContract>;
  inputs?: Record<string, InputContract>;
  /** Each agent's receipt contract, so a finish is sent as checked here. */
  receipts?: Record<string, ReceiptContract>;
  /** `connect.receipt_text: cloud`: text marked `share: cloud` may go. */
  receipt_text?: "local" | "cloud";
};

export type ContractFields = { action: ActionDescriptor } | { refusal: string };

/** A call refused here, before Cloud is asked: the reason names paths and codes. */
export const contractRefused = (reason: string) => ({
  allowed: false as const,
  code: "CONTRACT_REFUSED",
  reason,
  reference: null,
});

/**
 * The action as Cloud should see it, or why the call is refused before it
 * is ever sent: a brief or input that doesn't follow its contract, or a
 * brief the host doesn't show. Without contracts the action is unchanged.
 */
export function withContractFields(
  action: ActionDescriptor,
  input: ToolInput,
  contracts: CallContracts | null | undefined,
): ContractFields {
  if (!contracts || (!contracts.briefs && !contracts.inputs)) return { action };
  // Only these three keys are read; rules stay Cloud's.
  const document = {
    version: 3,
    rules: [],
    gates: [],
    budgets: [],
    receipts: {},
    ...contracts,
  } as unknown as PolicyDocument;
  const checked = checkContracts(document, action, input);
  if ("refusal" in checked) return checked;
  const brief = checked.values?.brief;
  const contract = brief ? contracts.briefs?.[action.resource.id] : undefined;
  if (!brief || !contract) return { action: checked.action };
  const projected = projectValue(
    projectShape(contract.shape),
    brief as Record<string, unknown>,
  );
  return {
    action: {
      ...checked.action,
      params: {
        ...checked.action.params,
        brief: projected,
      } as ActionDescriptor["params"],
    },
  };
}

/**
 * A finished step's receipt as the Cloud hook sends it when it has the
 * agent's contract: read here, with only what may leave the machine
 * (`checkedReceipt`), never the block as written.
 */
export function checkedReceiptFor(
  message: string,
  contract: ReceiptContract,
  agent: string,
  text: boolean,
): CheckedReceipt {
  const reading = readContractReceipt(message, contract, agent);
  const valid = reading.state === "valid";
  return checkedReceipt(
    {
      contract: contract.contract,
      state: reading.state,
      value: valid ? reading.value : null,
      issues: valid ? [] : reading.issues,
    },
    contract.shape,
    text,
  );
}

/**
 * A receipt with no declared contract, as the Cloud hook sends it: read
 * here by the fixed parser, its verdict, findings and usage only. Its
 * `reason`, `lesson` and every other word stay on the machine.
 */
export function fixedReceiptFor(message: string) {
  const read = parseReceipt(message);
  return {
    verdict: read?.verdict ?? null,
    findings: read?.findings ?? [],
    usage: read?.usage ?? {},
  };
}

/**
 * A finished step's receipt as the Cloud hook sends it, read here: checked
 * against the agent's contract when the hook has it, else as a fixed one.
 */
export const receiptFor = (
  message: string,
  contract: ReceiptContract | undefined,
  agent: string,
  text: boolean,
) =>
  contract
    ? { checked: checkedReceiptFor(message, contract, agent, text) }
    : fixedReceiptFor(message);

/**
 * A receipt contract as Cloud or a cache gave it, checked to be one; null
 * when it isn't. A copy only says how to read: Cloud still pins the digest
 * and checks the value again, so a changed copy can't make a receipt count.
 */
export function contractFrom(raw: unknown): ReceiptContract | null {
  const parsed = receiptContract.safeParse(raw);
  return parsed.success ? (parsed.data as ReceiptContract) : null;
}
