// The engine's entry point, which browsers get as @nodrail/sdk: it reaches no
// Node module (tests/browser-entries.test.ts).
export {
  ACCOUNTABLE_DOCUMENT_VERSION,
  COORDINATED_DOCUMENT_VERSION,
  BUDGET_LABELS,
  POLICY_DOCUMENT_VERSION,
  RUN_DOCUMENT_VERSION,
  budgetLabel,
  budgetMeasure,
  budgetMetrics,
  budgetSources,
  declaredGateId,
  declaredGates,
  evidenceContract,
  evidenceNeed,
  evidenceOf,
  guardsOf,
  hasContracts,
  isAccountable,
  limitsOf,
  numericBudget,
  pathLocksOf,
  runLimitsOf,
  telemetryBudgetsOf,
  sourceOf,
  condition,
  conditionOperators,
  effects,
  operationPattern,
  policyDocument,
  resourceScope,
  ruleInput,
  simulationRequest,
  type BudgetLabel,
  type BudgetMeasure,
  type BudgetMetric,
  type BudgetSource,
  type AccountableDocument,
  type Condition,
  type ContractsDocument,
  type EvidenceContract,
  type EvidenceNeed,
  type NumericBudget,
  type Effect,
  type PolicyBudget,
  type PolicyGate,
  type Requirement,
  type PolicyDocument,
  type PolicyRule,
  type ResourceScope,
  type RuleInput,
  type SimulationRequest,
} from "./policies.ts";
// Engine level 6: run limits and path locks (document version 5).
export {
  ACTIVE_LEASE_SECONDS,
  COORDINATION_ENGINE_LEVEL,
  COORDINATION_NEEDS_CONNECTION,
  globMatches,
  locksFor,
  pathLock,
  pathLockReason,
  runLimit,
  runLimitModes,
  runLimitReason,
  runLimitGroupBy,
  runLimitScopes,
  SESSION_HEARTBEAT_EVENTS,
  type FullRunLimit,
  type PathLock,
  type RunLimit,
  type RunLimitGroupBy,
  type RunLimitHolder,
  type RunLimitMode,
  type RunLimitScope,
  type SessionHeartbeatEvent,
} from "./policies.ts";
export {
  explainGuard,
  guardFinding,
  guardStates,
  loopGuard,
  type GuardCall,
  type GuardState,
  type LoopGuard,
} from "./loop-guard.ts";
export {
  TELEMETRY_ENGINE_LEVEL,
  TOKEN_TYPES,
  amountText,
  anyLimit,
  exhaustedReason,
  isTelemetryBudget,
  leverMatches,
  leverModel,
  leverReason,
  modelMatches,
  standingRefusal,
  telemetryAcross,
  telemetryBudget,
  telemetryBudgetStanding,
  telemetryStanding,
  telemetryStates,
  type AnyLimit,
  type ModelLever,
  type TelemetryAcross,
  type TelemetryBudget,
  type TelemetryBudgetStanding,
  type TelemetryMeasure,
  type TelemetryStanding,
  type TelemetryState,
  type TokenType,
} from "./telemetry-budget.ts";
export {
  evaluate,
  type Descriptor,
  type EvaluatedRule,
  type Evaluation,
} from "./evaluator.ts";
export { isPlainJson, type JsonValue } from "./json.ts";
export {
  simulate,
  type EvidenceShortfall,
  type GateResult,
  type SimulationInput,
  type SimulationResult,
} from "./simulator.ts";
export {
  MAIN_AGENT,
  budgetState,
  requirementMet,
  runContext,
  runEvent,
  unmetRequirements,
  type BudgetState,
  type RunContext,
  type RunEvent,
} from "./runs.ts";
export { isChange, type ChangeSubject } from "./changes.ts";
export {
  DEFAULT_ISSUE_PATTERN,
  ISSUE_KEY,
  MAX_ISSUE_KEY,
  issueFromBranch,
  issueKeyOf,
  issuePatternProblem,
  issueSources,
  type Issue,
  type IssueSource,
} from "./issue-key.ts";
export {
  explainLimit,
  type BudgetAuthority,
  type LimitState,
} from "./budget-ledger.ts";
export type { EvidenceReader, RemoteStatus } from "./run-evidence.ts";
export {
  permissionChanges,
  type PermissionChange,
  type PermissionImpact,
} from "./permission-changes.ts";
export { renderPermissionChanges } from "./permission-render.ts";
export { legacySubagentRuleProblem, type RuleTarget } from "./upgrades.ts";
export * from "./commands.ts";
export { decodeSpans, type ReceivedSpans } from "./otlp-decode.ts";
export {
  decodeMetrics,
  type MetricPoint,
  type ReceivedMetrics,
  type Temporality,
} from "./otlp-metrics-decode.ts";
export {
  decodeLogs,
  type LogRecordPoint,
  type ReceivedLogs,
} from "./otlp-logs-decode.ts";
export type { SpanRecord } from "./otlp.ts";
// Named here so packages whose declarations carry a policy document can name them.
export type {
  Classification,
  ResolvedProperty,
  ResolvedShape,
  Role,
} from "./shapes/types.ts";
