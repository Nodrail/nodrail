import "server-only";
import { createHash } from "node:crypto";
import { fingerprint } from "@nodrail/sdk/protocol";
import {
  MAX_STORED_ISSUES,
  surfaceCoverage,
} from "@/contracts/v1/declared-contracts";
import {
  canAuthorize,
  safeValidationIssue,
  type ContractEventDto,
} from "@/contracts/v1/contract-events";
import { CLOUD_SOURCE_LABEL } from "@/contracts/v1/reporting";
import {
  CONTRACT_DIALECT,
  cloudValue,
  isDeclaredPath,
  readCheckedReceipt,
  readContractReceipt,
  type CheckedReceipt,
  type ReceiptContract,
  type ReceiptReading,
  type ResolvedProperty,
} from "@/contracts/v1/shapes-engine";
import type { RuntimeContext } from "@/server/db/context";
import type { ReceiptRecord } from "@/server/modules/runs/history";
import {
  disclosedIssuePath,
  keepAuthoritative,
  keptFrom,
  pinnedProjection,
  sortedProjection,
} from "./authoritative";

/**
 * A step's receipt on the Cloud runtime path: read
 * by the server with the agent's receipt contract from the live policy, by
 * the engine's own reader, so the gate that checks it and the hook that
 * sent it agree. What the run keeps is the record the engine's gates read,
 * minus classified values and minus free text the contract doesn't share
 * (`cloudValue`); what views keep is an authoritative event with only the
 * projection of that.
 */

/** Where the runtime captured the final message. */
export type Capture = ReceiptRecord["via"];

/**
 * What a hook sent: the block as written, a declared receipt it checked,
 * a reading of its own, or nothing.
 */
export type SentReceipt =
  { text: string } | { checked: CheckedReceipt } | object | undefined;

const NO_MESSAGE: ReceiptReading = {
  state: "missing",
  format: "fenced",
  reason: "the step ended without a final message the hook could read",
  issues: [{ path: "(value)", code: "not-final" }],
};

/**
 * The receipt read against the contract, for the agent the runtime saw
 * dispatched: the block as written, or the value a hook checked, which is
 * validated again here. Any other reading of a hook's own is refused,
 * never trusted.
 */
export function readDeclaredReceipt(
  sent: SentReceipt,
  contract: ReceiptContract,
  agent: string,
): ReceiptReading {
  if (!sent) return NO_MESSAGE;
  if ("text" in sent) return readContractReceipt(sent.text, contract, agent);
  if ("checked" in sent) return readCheckedReceipt(sent.checked, contract);
  return {
    state: "invalid",
    format: contract.format,
    reason: `${agent} has a declared receipt contract: send the receipt block as written, so Cloud reads it`,
    issues: [{ path: "(value)", code: "parse" }],
  };
}

/**
 * A value without what a `secret` or `pii` classification covers. Also
 * what verifier evidence keeps for the gate evaluator.
 */
export function unclassified(
  properties: Record<string, ResolvedProperty>,
  value: Record<string, unknown>,
): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const [name, found] of Object.entries(value)) {
    const property = properties[name];
    if (!property || property.classification !== null) continue;
    kept[name] = keptValue(property, found);
  }
  return kept;
}

function keptValue(property: ResolvedProperty, value: unknown): unknown {
  if (property.type === "object")
    return unclassified(property.properties, value as Record<string, unknown>);
  if (property.type === "list")
    return (value as unknown[]).map((item) => keptValue(property.of, item));
  return value;
}

const projectionOf = (contract: ReceiptContract) =>
  sortedProjection(contract.shape);

const disclosed = disclosedIssuePath;

/**
 * A reading as Cloud keeps it: a valid value without classified values and
 * without free text the contract doesn't mark `share: cloud`; shared text
 * is redacted and capped (`cloudValue`). Cloud enforces the contract's
 * marks, not the project's opt-in: a hook whose project keeps text local
 * leaves it out before sending. Whatever the hook sent, nothing else is
 * kept, and a gate's `where` reads what is.
 */
export function keptReading(
  reading: ReceiptReading,
  contract: ReceiptContract,
): ReceiptReading {
  return reading.state === "valid"
    ? { ...reading, value: cloudValue(contract.shape, reading.value, true) }
    : reading;
}

/**
 * The record a finished step keeps: the engine's `ReceiptRecord`, its
 * value as `keptReading` leaves it (a gate's `where` on a classified or
 * unshared text value stays unmet in Cloud), its issues with only declared
 * paths.
 */
export function receiptRecord(
  reading: ReceiptReading,
  contract: ReceiptContract,
  via: Capture,
): ReceiptRecord {
  const valid = reading.state === "valid";
  const projection = projectionOf(contract);
  return {
    name: contract.name,
    contract: contract.contract,
    state: reading.state,
    via,
    value: valid ? reading.value : null,
    findings: valid ? reading.findings : null,
    issues: valid
      ? []
      : safeIssuesOf(reading, (path) => disclosed(projection, path)),
    reason: issueReason(reading, (path) => disclosed(projection, path)),
  };
}

/** A code the engine names, or `other`: never anything a value said. */
const safeCode = (code: string) =>
  safeValidationIssue.shape.code.parse(code) as string;

/** A reading's issues by the paths `name` lets through, and safe codes. */
function safeIssuesOf(
  reading: ReceiptReading,
  name: (path: string) => string | null | undefined,
) {
  return reading.state === "valid"
    ? []
    : reading.issues.slice(0, MAX_STORED_ISSUES).map((issue) => ({
        path: name(issue.path) ?? "(value)",
        code: safeCode(issue.code),
      }));
}

/**
 * Why a receipt isn't usable, from paths and codes only: never the
 * engine's prose, which can quote a key or an agent name the agent wrote.
 * Kept with the run, a path is one the projection discloses; answered to
 * the hook, so the agent can fix it, one the contract declares.
 */
export function issueReason(
  reading: ReceiptReading,
  name: (path: string) => string | null | undefined,
) {
  if (reading.state === "valid") return null;
  if (reading.state === "missing")
    return "no receipt ended the step's final message";
  const issues = safeIssuesOf(reading, name);
  const list = issues.map(({ path, code }) => `${path}: ${code}`).join(", ");
  return `the receipt doesn't follow its contract${list ? ` (${list})` : ""}`;
}

/** Two finishes say the same when their readings are equal, wherever captured. */
export const sameReading = (a: ReceiptRecord, b: ReceiptRecord) =>
  fingerprint({ ...a, via: null }) === fingerprint({ ...b, via: null });

/** Whether a gate can use it: anything else may still be replaced. */
export const usable = (record: ReceiptRecord | undefined) =>
  record?.state === "valid";
type Finished = {
  step: string;
  agent: string;
  at: string;
  verdict: string | null;
};

/**
 * A finished step's receipt as the event a gate explanation reads: Cloud
 * read it on the runtime path, so it is authoritative and server-validated.
 * Its values are the run's (so a condition is judged as the engine judges
 * it), and the paths the projection withholds are marked, so an
 * explanation shows only what the contract reports.
 */
export function stepReceiptEvent(
  finished: Finished,
  record: ReceiptRecord,
  contract: ReceiptContract,
): ContractEventDto {
  const projection = projectionOf(contract);
  const captured = record.state !== "missing";
  const issues = record.issues.map(({ path, code }) => {
    const safe = safeValidationIssue.safeParse({ path, code });
    return safe.success ? safe.data : { path: null, code: "other" as const };
  });
  const state = {
    authority: "authoritative" as const,
    capture: captured ? ("captured" as const) : ("missing" as const),
    validation: captured ? (record.state as "valid" | "invalid") : null,
    validatedBy: captured ? ("server" as const) : null,
  };
  return {
    id: `step:${finished.step}`,
    surface: "receipt",
    coverage: surfaceCoverage.receipt,
    contract: {
      name: record.name,
      digest: record.contract,
      dialect: CONTRACT_DIALECT,
      projectionDigest: projection.digest,
      availability: "pinned",
    },
    provenance: {
      authority: "authoritative",
      producerClass: "agent-reported",
      sourceLabel: CLOUD_SOURCE_LABEL,
      installation: "",
      agent: finished.agent,
      runId: null,
      step: finished.step,
      actionDigest: null,
      subject: null,
      occurredAt: finished.at,
      receivedAt: finished.at,
    },
    ...state,
    projectionValidation: null,
    verdict: record.state === "valid" ? finished.verdict : null,
    findingsCount: record.findings,
    execution: null,
    delivered: null,
    fields: (record.value ?? {}) as ContractEventDto["fields"],
    redacted: projection.withheld,
    absent: [],
    issues: issues.slice(0, MAX_STORED_ISSUES),
    issueCount: issues.length,
    authorizes: canAuthorize(state),
  };
}

/**
 * Keeps the reading as an authoritative event: validated here, by the
 * server, against the pinned contract, with only its projection. Once per
 * distinct reading of a step; a repeat changes nothing.
 */
export async function keepReceiptEvent(
  context: RuntimeContext,
  where: { runId: string; step: string; agent: string },
  read: {
    contract: ReceiptContract;
    record: ReceiptRecord;
    reading: ReceiptReading;
  },
) {
  const { contract, record, reading } = read;
  const projection = await pinnedProjection(
    context,
    "receipt",
    contract.contract,
    contract.shape,
  );
  const key = createHash("sha256")
    .update(
      `${where.runId}\n${where.step}\n${fingerprint({ ...record, via: null })}`,
    )
    .digest("hex");
  await keepAuthoritative(context, {
    surface: "receipt",
    producerClass: "agent-reported",
    contract: { name: contract.name, digest: contract.contract },
    idempotencyKey: `receipt:${key}`,
    runId: where.runId,
    agent: where.agent,
    step: where.step,
    actionDigest: null,
    kept: keptFrom(reading, projection, "receipt"),
    execution: null,
    delivered: null,
  });
}

/** Why a receipt isn't usable, as the hook is answered: by declared path. */
export const answerReason = (
  reading: ReceiptReading,
  contract: ReceiptContract,
) =>
  issueReason(reading, (path) =>
    isDeclaredPath(contract.shape, path) ? path : null,
  );
