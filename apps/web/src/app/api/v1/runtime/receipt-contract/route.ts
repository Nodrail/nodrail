import { receiptContractFor } from "@/server/modules/runs/steps";
import { runtimeRoute } from "@/server/runtime-api";

/**
 * The receipt contract Cloud reads an agent's receipts with, from the
 * environment's live policy (`?agent=`), so a hook checks a receipt with
 * the contract that counts, whether or not `nodrail apply` wrote it to the
 * project. `{ contract: null }` when the agent has none. The same scopes
 * as recording a step.
 */
export const GET = runtimeRoute(
  ["decisions:write", "actions:submit"],
  async (context, { request }) =>
    receiptContractFor(context, request.nextUrl.searchParams.get("agent")),
);
