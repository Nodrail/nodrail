import "server-only";
import {
  hasContracts,
  requirementMet,
  type ContractsDocument,
  type PolicyDocument,
  type Requirement,
  type RunContext,
  type SimulationResult,
} from "@nodrail/sdk";
import {
  explainRequirement,
  explainRunShortfall,
  type ContractCheckDto,
} from "@/contracts/v1/contract-explain";
import type { RequirementStatusDto } from "@/contracts/v1/runs";
import { stepReceiptEvent } from "@/server/modules/contracts/runtime-receipts";

type Finished = Extract<
  RunContext["events"][number],
  { type: "step.finished" }
>;

/** The agent's latest finished step in the run. */
function lastFinished(agent: string, run: RunContext | null) {
  const finished = run?.events.findLast(
    (event) => event.type === "step.finished" && event.agent === agent,
  );
  return finished?.type === "step.finished" ? finished : null;
}

/**
 * For a requirement on a declared receipt (C01): why it is met or not, at
 * path level, from the agent's latest receipt. When that receipt meets it
 * but the engine says the run doesn't, the run is why: the work changed
 * after the step began, or the revision it reviewed is unknown.
 */
function contractCheck(
  document: ContractsDocument,
  requirement: Requirement,
  finished: Finished | null,
  met: boolean,
): ContractCheckDto | undefined {
  const contract = document.receipts[requirement.agent];
  if (!requirement.contract || !contract) return undefined;
  const event =
    finished?.receipt && stepReceiptEvent(finished, finished.receipt, contract);
  const check = explainRequirement(
    {
      agent: requirement.agent,
      verdicts: requirement.verdicts,
      where: requirement.where ?? [],
      authority: requirement.authority ?? "agent-reported",
      contractDigest: requirement.contract,
      // Cloud doesn't see the work's revision; the engine judges `subject`.
      subjectRevision: null,
    },
    event || null,
  );
  if (met || !check.met) return check;
  return explainRunShortfall(
    requirement,
    check,
    requirement.subject === "revision",
  );
}

/**
 * Every requirement of the gate that decided, as the run stood: met or not
 * (judged as the engine judges it), what its agent last reported, and for
 * a declared receipt, the path-level reason. Kept with the hold so a
 * reviewer sees "qa reported fail", not only the rule. Undefined unless a
 * gate decided.
 */
export function gateRequirements(
  document: PolicyDocument,
  result: SimulationResult,
  run: RunContext | null,
): RequirementStatusDto[] | undefined {
  if (result.reason !== "gate" || document.version === 1) return undefined;
  const gate = document.gates.find(({ id }) => id === result.matchedRuleId);
  if (!gate) return undefined;
  const checkers = new Set(gate.requires.map(({ agent }) => agent));
  return gate.requires.map((requirement: Requirement) => {
    const met =
      run !== null && requirementMet(requirement, run.events, checkers);
    const finished = lastFinished(requirement.agent, run);
    const check = hasContracts(document)
      ? contractCheck(document, requirement, finished, met)
      : undefined;
    return {
      ...requirement,
      met,
      reported: finished
        ? { verdict: finished.verdict, at: finished.at }
        : null,
      ...(check ? { check } : {}),
    };
  });
}
