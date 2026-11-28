import "server-only";
import type { z } from "zod";
import type { runEventAttributes } from "@/contracts/v1/reporting";

type Attributes = z.infer<typeof runEventAttributes>;

/**
 * What M4 keeps of a run event: an action's input digest, a call's
 * execution, and who stopped or resumed the run. Digests, states and ids
 * only: a stop's reason never leaves the machine.
 */
export function stopDetails(a: Attributes) {
  return {
    inputSha256: a["nodrail.input_sha256"],
    execution: a["nodrail.execution"],
    stopBy: a["nodrail.stop.by"],
    stopGuard: a["nodrail.stop.guard"],
  };
}
