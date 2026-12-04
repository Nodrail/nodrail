// A step finishing on the Cloud hook: its receipt read here, sent, and,
// when Cloud says the hook read it with an out-of-date contract, read
// again with Cloud's current one and sent once more, which replaces it.
import type { NodrailClient, StepEvent } from "./client.ts";
import type { Environment } from "./connection.ts";
import { hookReceipt } from "./hook-contracts.ts";
import { staleNote } from "./receipt-answers.ts";

const stale = (answer: unknown) =>
  (answer as { receipt?: { stale?: unknown } } | null)?.receipt?.stale === true;

/**
 * Cloud's answer to the finish, and what the person should be told. When
 * Cloud says the contract the hook read with is out of date, the hook asks
 * for Cloud's current one (none: the agent has no contract now, so its copy
 * goes and the receipt is read as a fixed one) and sends once more. A
 * contracts file found out of date is said so even when that resend counts.
 */
export async function finishStep(
  client: NodrailClient,
  body: StepEvent,
  message: string,
  where: { cwd: string; env: Environment; cache: string },
) {
  const { agent } = body.step;
  const sources = {
    current: () => client.receiptContract(agent),
    cache: where.cache,
  };
  const send = async (receipt: StepEvent["receipt"] | null) => {
    try {
      return await client.step({ ...body, ...(receipt ? { receipt } : {}) });
    } catch {
      // Unrecorded, the step has no verdict, and a gate that needs it stays closed.
      return null;
    }
  };
  let read = await hookReceipt(message, agent, where, sources);
  let answer = await send(read.receipt);
  if (!stale(answer)) return { answer, note: read.note };
  const fromFile = read.source === "file";
  read = await hookReceipt(message, agent, where, { ...sources, fresh: true });
  if (!read.note) answer = await send(read.receipt);
  return {
    answer,
    note:
      read.note ??
      (fromFile
        ? `Nodrail: .nodrail/contracts.json is out of date for ${agent}. Run nodrail apply.`
        : staleNote(answer, agent)),
  };
}
