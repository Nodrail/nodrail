// A job's inputs, read by `nodrail job run` before it fills the brief:
// each a saved query, as the locked nodrail.yaml saves it, run the way
// `nodrail runs query` runs it, over this machine's run ledger
// (`source: local`) or by the control plane (`source: cloud`, with the
// person's or CI's NODRAIL_TOKEN). A job that runs elsewhere
// (`github-actions`, `command`) gets only what may leave this machine,
// its runs by their ref. Each input's provenance (its query, digest, count
// and the ids it showed) goes into the attempt's `run.started`.
import {
  hasContracts,
  keysOf,
  stepQuery,
  type PolicyDocument,
  type StepQueryInput,
} from "@nodrail/sdk";
import { runRef } from "@nodrail/sdk/command-line";
import {
  canonicalJson,
  inputQuery,
  inputRoom,
  leavingAnswer,
  provenanceOf,
  renderInput,
  runsElsewhere,
  type InputProvenance,
  type LeavingContext,
  type RenderedInput,
  type SetupJob,
} from "@nodrail/sdk/yaml";
import type { Command } from "../context.ts";
import { CliError } from "../io.ts";
import { sha256 } from "../project/lockfile.ts";
import { cloudAnswer, localAnswer } from "../commands/query.ts";

export type JobInputs = {
  /** What the brief's `{{ inputs.<name> }}` placeholders hold. */
  scope: Record<string, RenderedInput>;
  provenance: InputProvenance[];
};

/** A saved query's digest: its checked form as canonical JSON, hashed. */
export const queryDigest = (query: unknown) =>
  `sha256:${sha256(canonicalJson(query))}`;

/**
 * What decides what leaves for a job that runs elsewhere, from the locked
 * policy: each agent's receipt contract now, by its digest, and the keys.
 */
function leavingContext(document: PolicyDocument): LeavingContext {
  const receipts = hasContracts(document) ? document.receipts : {};
  return {
    contracts: (agent, receipt) => {
      const contract = Object.hasOwn(receipts, agent)
        ? receipts[agent]
        : undefined;
      return contract?.name === receipt
        ? { shape: contract.shape, contract: contract.contract }
        : null;
    },
    keys: keysOf(document),
  };
}

/**
 * Each input the job declares, read in order, or null when it declares
 * none. Throws a CliError naming the input that can't be read.
 */
export async function readJobInputs(
  command: Command,
  job: SetupJob,
  locked: {
    document: PolicyDocument;
    /** The saved queries, from the nodrail.yaml the lock was checked against. */
    queries: Record<string, StepQueryInput>;
  },
): Promise<JobInputs | null> {
  const declared = Object.entries(job.brief.inputs ?? {});
  if (!declared.length) return null;
  const { io } = command;
  const { document, queries: saved } = locked;
  const elsewhere = runsElsewhere(job.runs_on);
  const scope: JobInputs["scope"] = {};
  const provenance: InputProvenance[] = [];
  let used = 0;
  for (const [name, input] of declared) {
    const found = Object.hasOwn(saved, input.query)
      ? saved[input.query]
      : undefined;
    if (!found)
      throw new CliError(
        `input ${name} reads query ${input.query}, which nodrail.yaml doesn't save under queries:.`,
      );
    const checked = stepQuery.parse(found);
    const query = inputQuery(checked, input);
    let answer;
    try {
      answer =
        input.source === "cloud"
          ? await cloudAnswer(await command.api(), query)
          : localAnswer(query, { cwd: io.cwd, env: io.env, home: io.home });
    } catch (error) {
      throw new CliError(
        `input ${name} (query ${input.query}, ${input.source}) can't be read: ${(error as Error).message}`,
      );
    }
    // Only what may leave this machine goes to a job that runs elsewhere.
    if (elsewhere)
      answer = leavingAnswer(answer, query, leavingContext(document));
    // Its text names runs by their ref for a job that runs elsewhere; its
    // provenance keeps their names, which the ledger and reports read.
    const reading = renderInput(
      name,
      answer,
      { ...input, ...(elsewhere ? { runName: runRef } : {}) },
      inputRoom(used),
    );
    used += reading.text.length;
    scope[name] = {
      text: reading.text,
      ids: reading.ids,
      count: reading.count,
    };
    provenance.push(provenanceOf(name, input, queryDigest(checked), reading));
  }
  return { scope, provenance };
}
