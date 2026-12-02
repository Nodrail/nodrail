// A step finishing on the Cloud hook: its receipt read here, sent, and,
// when Cloud says the hook read it with an out-of-date contract, read
// again with Cloud's current one and sent once more, which replaces it.
import type { NodrailClient, StepEvent } from "./client.ts";
import type { Environment } from "./connection.ts";
import { hookReceipt } from "./hook-contracts.ts";
import { staleNote } from "./receipt-answers.ts";

const stale = (answer: unknown) =>
  (answer as { receipt?: { stale?: unknown } } | null)?.receipt?.stale === true;

/** Cloud's answer to the finish, and what the person should be told. */
export async function finishStep(
  client: NodrailClient,
  body: StepEvent,
  message: string,
  where: { cwd: string; env: Environment },
) {
  const { agent } = body.step;
  const current = () => client.receiptContract(agent);
  const send = async (receipt: StepEvent["receipt"] | null) => {
    try {
      return await client.step({ ...body, ...(receipt ? { receipt } : {}) });
    } catch {
      // Unrecorded, the step has no verdict, and a gate that needs it stays closed.
      return null;
    }
  };
  let read = await hookReceipt(message, agent, where, { current });
  let answer = await send(read.receipt);
  if (stale(answer)) {
    read = await hookReceipt(message, agent, where, { current, fresh: true });
    if (!read.note) answer = await send(read.receipt);
  }
  return { answer, note: read.note ?? staleNote(answer, agent) };
}
