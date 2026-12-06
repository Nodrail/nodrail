// `@nodrail/sdk/ledger`: the local run ledger as the hooks use it,
// for the CLI and mediated connectors. Write only under `withRunLock`, so a
// hook deciding the next call in the same run sees what was written; and
// numeric budgets (reserve, settle, reconcile) and local evidence. Node only.
import {
  mediatedSettlement,
  type MediatedSettlement,
} from "./budget-ledger.ts";
import { readRun, record } from "./ledger.ts";

export {
  MAX_EVENTS,
  ledgerDirectory,
  readRun,
  readRuns,
  record,
  runFile,
  runKey,
  withRunLock,
  type Environment,
} from "./ledger.ts";
export { git, issueKey, nodrailDirectory } from "./run-key.ts";
export {
  DISPATCH_REF,
  listDispatches,
  releaseDispatchSession,
} from "./dispatch-leases.ts";
export { currentIssue, sharedIssue, type IssueSettings } from "./hook-issue.ts";
export { pinIssue, pinnedIssue, type RunIssue } from "./run-issue.ts";
export { localScorecard } from "./local-scorecard.ts";
export {
  covers,
  earlierDelivery,
  explainLimit,
  holds,
  limitState,
  mediatedSettlement,
  openKeys,
  reconcile,
  reservationsFor,
  settle,
  settlements,
  type BudgetAuthority,
  type BudgetCall,
  type LimitState,
  type MediatedSettlement,
  type Settlement,
} from "./budget-ledger.ts";
export {
  MAX_STOP_REASON,
  latestStop,
  pendingGuardStop,
  resumeInLedger,
  stopInLedger,
  stopReason,
  stopRefusal,
  type RunResumed,
  type RunStopped,
  type StopChange,
} from "./run-stop.ts";
export {
  dayWindow,
  isTimeZone,
  localDate,
  type DayWindow,
} from "./budget-windows.ts";
export {
  CHECK_ISOLATIONS,
  CHECK_PRODUCER,
  EVIDENCE_RUN_PRODUCER,
  evidenceDirectory,
  evidenceEvent,
  evidenceFile,
  readEvidence,
  recordEvidence,
  type EvidenceEvent,
} from "./evidence.ts";
export {
  fetchEvidenceStatus,
  readRemoteConfig,
  remoteStatuses,
  POSITIVE_CACHE_MS,
  REMOTE_TIMEOUT_MS,
  type RemoteAsk,
  type RemoteConfig,
} from "./evidence-remote.ts";
export {
  DEFAULT_RECEIPTS,
  MAX_RECEIPTS,
  listReceipts,
  parseSince,
  type ListedReceipt,
  type ReceiptFilters,
} from "./receipt-list.ts";
export {
  describeEvidence,
  evidenceShortfall,
  pinnedProducer,
  type EvidenceReader,
  type RemoteStatus,
} from "./run-evidence.ts";

/**
 * Settles a mediated call's budget reservation and records what it measured
 * (the connector's `BudgetSettler`): succeeded is consumed, failed and
 * not-called are released, unknown stays counted. Call it holding the
 * run's lock, right after the call is recorded. Returns what it wrote.
 */
export function settleMediatedCall(
  directory: string,
  run: string,
  call: MediatedSettlement,
  now: Date = new Date(),
) {
  const written = mediatedSettlement(
    readRun(directory, run),
    call,
    now.toISOString(),
  );
  for (const event of written) record(directory, run, event);
  return written;
}
