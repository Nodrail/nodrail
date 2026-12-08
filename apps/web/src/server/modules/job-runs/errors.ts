import "server-only";
import {
  lifecycleRejections,
  type LifecycleRejection,
} from "@/contracts/v1/job-lifecycle";
import {
  evidenceFailure,
  refusalResponse,
} from "@/server/modules/evidence/errors";

/**
 * A workflow's lifecycle event refused for one stated reason. The token,
 * the verifier and the body are read as evidence reads them, so their
 * refusals are evidence's own, with the same codes and statuses.
 */
export class LifecycleError extends Error {
  readonly status: number;
  constructor(readonly code: LifecycleRejection) {
    super(code);
    this.status = lifecycleRejections[code];
  }
}

/** The API's error shape for a refusal of either kind, or null for anything else. */
export function lifecycleFailure(error: unknown) {
  if (error instanceof LifecycleError) return refusalResponse(error);
  return evidenceFailure(error);
}
