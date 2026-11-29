import "server-only";
import type { z } from "zod";
import type { runEventAttributes } from "@/contracts/v1/reporting";

type Attributes = z.infer<typeof runEventAttributes>;

/**
 * What M2 keeps of a budget run event: the budget, the amount in its unit,
 * how the reservation settled, the path it measured, and the call's hashed
 * budget key. Ids, states and amounts only: a person's note never leaves
 * the machine, and the raw tool_use_id never does either.
 */
export function budgetDetails(a: Attributes) {
  return {
    budget: a["nodrail.budget"],
    amount: a["nodrail.amount"],
    unit: a["nodrail.unit"],
    state: a["nodrail.state"],
    call: a["nodrail.call"],
    measuredPath: a["nodrail.measured.path"],
  };
}
