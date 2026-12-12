// The calls that went ahead while the control plane couldn't answer
// (`run.unreachable`, run-watched.ts), as they are told to it once it
// answers again (feature `run.unanswered`): `POST /runtime/runs/unanswered`.
// They wait in the decision queue with everything else a hook reports, so
// telling them never holds a call up and changes no answer. They are a
// record for people: the control plane decides and counts nothing from them.
import { createHash, randomUUID } from "node:crypto";
import { runRef } from "./reporting-spans.ts";
import type { RunEvent } from "./runs.ts";
import type { Counts } from "./telemetry.ts";

type Unreachable = Extract<RunEvent, { type: "run.unreachable" }>;

/**
 * One such call, as it is sent: the tool and the operation by their names,
 * the ids of the run limits and budgets it went past, and when. The run is
 * named by its hash, and nothing else of the record leaves: no command,
 * argument, path, agent or key.
 */
export type UnansweredItem = {
  run_ref: string;
  call: {
    /** The same for a call told again, so it is kept once. */
    digest: string;
    tool: string;
    operation: string;
    entries: string[];
    at: string;
  };
};

/** The ledger's record of such a call as it waits to be sent. */
export function unansweredItem(
  run: string,
  event: Unreachable,
): UnansweredItem {
  // The host's id for the call tells two calls alike apart; without one,
  // a random value does: what is queued keeps it, however often it is sent.
  const once = event.key ?? randomUUID();
  return {
    run_ref: runRef(run),
    call: {
      digest: createHash("sha256")
        .update(JSON.stringify([run, once, event.at]))
        .digest("hex"),
      tool: event.tool,
      operation: event.operation,
      entries: event.entries,
      at: event.at,
    },
  };
}

/** One request's body: calls of one run. */
export type UnansweredRequest = {
  run_ref: string;
  calls: UnansweredItem["call"][];
};

/** The items as requests, each of one run and within `limits`, in order. */
export function unansweredRequests(
  items: readonly UnansweredItem[],
  limits: { items: number; bytes: number },
): UnansweredRequest[] {
  const out: UnansweredRequest[] = [];
  const open = new Map<string, { request: UnansweredRequest; size: number }>();
  for (const { run_ref, call } of items) {
    const bytes = Buffer.byteLength(JSON.stringify(call)) + 1;
    let current = open.get(run_ref);
    if (
      !current ||
      current.request.calls.length >= limits.items ||
      current.size + bytes > limits.bytes
    ) {
      current = { request: { run_ref, calls: [] }, size: 0 };
      open.set(run_ref, current);
      out.push(current.request);
    }
    current.request.calls.push(call);
    current.size += bytes;
  }
  return out;
}

/**
 * Sends the items, counting what became of each. A control plane that
 * doesn't take them is sent none, and the run's ledger keeps them all the
 * same. A failure worth trying again is thrown by `send`, and the queue
 * then keeps them; each other answer is final, and holds up nothing after.
 */
export async function sendUnanswered(
  items: readonly UnansweredItem[],
  to: {
    takes: () => Promise<boolean>;
    send: (
      body: UnansweredRequest,
    ) => Promise<{ ok: boolean; code: string; json: unknown }>;
    counts: Counts;
    limits: { items: number; bytes: number };
  },
) {
  if (!items.length || !(await to.takes())) return;
  const { counts } = to;
  for (const body of unansweredRequests(items, to.limits)) {
    const told = body.calls.length;
    const answer = await to.send(body);
    if (!answer.ok) {
      counts.rejected += told;
      counts.lastRejection = answer.code;
      continue;
    }
    const said = answer.json as { recorded?: unknown } | null;
    if (typeof said?.recorded !== "number") {
      counts.unknown += told;
      continue;
    }
    // Fewer than sent: the machine's room for the day is full.
    const kept = Math.min(said.recorded, told);
    counts.sent += kept;
    if (kept === told) continue;
    counts.rejected += told - kept;
    counts.lastRejection = "LIMIT_REACHED";
  }
}
