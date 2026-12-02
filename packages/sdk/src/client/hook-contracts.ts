// The Cloud hook's declared contracts: `nodrail apply` writes the
// compiled brief and input contracts to `.nodrail/contracts.json`, as it
// writes `connections.json`, and the hook sends what Cloud's rules read
// from them: the started agent's brief as its reporting projection in
// `params.brief`, an operation's input with classified fields as
// `[classified]`. The checking is the SDK's (`withContractFields`), loaded
// from its own file only for a call a contract covers, so the hook that
// runs on every call stays small and carries no schema or YAML library.
// Without the file nothing changes, and Cloud keeps a `where` on a brief
// closed. A contract that covers the call but can't be checked here blocks
// it: an unchecked brief must not reach Cloud as if it were valid.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type {
  CallContracts,
  ContractFields,
  checkedReceiptFor,
  withContractFields,
} from "./contract-fields.ts";
import { agentName } from "../names.ts";
import { receiptText } from "../hook-runs.ts";
import type { CheckedReceipt } from "../shapes/receipt.ts";
import type { ActionDescriptor } from "./protocol.ts";
import type { Environment } from "./connection.ts";

/** Where `nodrail apply` writes the contracts, from the project folder. */
export const CONTRACTS_FILE = ".nodrail/contracts.json";

/** Larger than any compiled closure; a bigger file isn't apply's. */
const MAX_BYTES = 1024 * 1024;

/** How far up from the session's folder the project folder may be. */
const MAX_DEPTH = 32;

type Chunk = {
  withContractFields: typeof withContractFields;
  checkedReceiptFor: typeof checkedReceiptFor;
};

/** The SDK's checker: its own bundle next to the hook, or the source in tests. */
export const loadChecker = (): Promise<Chunk> => {
  const specifier = import.meta.url.endsWith(".ts")
    ? "./contract-fields.ts"
    : "./nodrail-hook-contracts.mjs";
  return import(specifier) as Promise<Chunk>;
};

/** The contracts file: the host's project folder, else the nearest above `cwd`. */
export const findContractsFile = (cwd: string, env: Environment) =>
  findProjectFile(cwd, env, CONTRACTS_FILE);

export function findProjectFile(cwd: string, env: Environment, name: string) {
  const project = env.CLAUDE_PROJECT_DIR?.trim();
  if (project) {
    const file = join(resolve(project), name);
    return existsSync(file) ? file : null;
  }
  let folder = resolve(cwd);
  for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
    const file = join(folder, name);
    if (existsSync(file)) return file;
    const parent = dirname(folder);
    if (parent === folder) return null;
    folder = parent;
  }
  return null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The file's contracts, or why it can't be read. */
function readContracts(file: string): CallContracts | string {
  let raw: unknown;
  try {
    const text = readFileSync(file, "utf8");
    if (Buffer.byteLength(text) > MAX_BYTES) return "it is too large";
    raw = JSON.parse(text);
  } catch (error) {
    return (error as Error).message;
  }
  if (!isRecord(raw) || raw.version !== 1) return "it isn't version 1";
  const { briefs, inputs, receipts } = raw;
  if (
    (briefs !== undefined && !isRecord(briefs)) ||
    (inputs !== undefined && !isRecord(inputs)) ||
    (receipts !== undefined && !isRecord(receipts))
  )
    return "its briefs, inputs or receipts aren't objects";
  return {
    ...(briefs ? { briefs: briefs as CallContracts["briefs"] } : {}),
    ...(inputs ? { inputs: inputs as CallContracts["inputs"] } : {}),
    ...(receipts ? { receipts: receipts as CallContracts["receipts"] } : {}),
    ...(raw.receipt_text === "cloud" ? { receipt_text: "cloud" as const } : {}),
  };
}

/** Whether a contract in the file covers this call: a brief or an input. */
function covers(contracts: CallContracts, action: ActionDescriptor) {
  const starts =
    (action.tool === "claude-code" || action.tool === "codex") &&
    action.operation === "agent" &&
    action.resource.kind === "agent";
  if (starts && Object.hasOwn(contracts.briefs ?? {}, action.resource.id))
    return true;
  return Object.hasOwn(
    contracts.inputs ?? {},
    `${action.tool}.${action.operation}`,
  );
}

const refused = (why: string): ContractFields => ({
  refusal: `Nodrail: ${why}, so this action is blocked.`,
});

/**
 * The action as Cloud should see it, or why it is refused before Cloud is
 * asked. Unchanged when no contracts file is there or none covers the call.
 */
export async function hookContractFields(
  action: ActionDescriptor,
  input: Record<string, unknown>,
  where: { cwd: string; env: Environment },
  load: () => Promise<Chunk> = loadChecker,
): Promise<ContractFields> {
  const file = findContractsFile(where.cwd, where.env);
  if (!file) return { action };
  const contracts = readContracts(file);
  if (typeof contracts === "string")
    return refused(
      `${CONTRACTS_FILE} can't be read (${contracts}); run nodrail apply`,
    );
  if (!covers(contracts, action)) return { action };
  let checker: Chunk;
  try {
    checker = await load();
  } catch {
    return refused(
      "this call has a declared contract and the hook couldn't load its checker",
    );
  }
  return checker.withContractFields(action, input, contracts);
}

/** What a finished step sends: the receipt checked here, or the block as written. */
export type HookReceipt = { checked: CheckedReceipt } | { text: string };

/**
 * A finished step's receipt for Cloud. With the agent's receipt contract in
 * the contracts file, it is read here and sent checked: free text only
 * where the contract marks it `share: cloud` and the project shares it
 * (`receipt_text: cloud`), redacted and capped. Without one, or when the
 * checker can't load, the block as written goes, and Cloud keeps none of
 * its unshared text. Null when there is nothing to send.
 */
export async function hookReceipt(
  message: string,
  agent: string,
  where: { cwd: string; env: Environment },
  load: () => Promise<Chunk> = loadChecker,
): Promise<HookReceipt | null> {
  const block = receiptText(message, agent);
  const raw = block === null ? null : { text: block };
  const file = findContractsFile(where.cwd, where.env);
  const contracts = file ? readContracts(file) : null;
  if (!contracts || typeof contracts === "string") return raw;
  const name = agentName(agent);
  const contract = Object.hasOwn(contracts.receipts ?? {}, name)
    ? contracts.receipts![name]
    : undefined;
  if (!contract) return raw;
  try {
    const checker = await load();
    return {
      checked: checker.checkedReceiptFor(
        message,
        contract,
        agent,
        contracts.receipt_text === "cloud",
      ),
    };
  } catch {
    return raw;
  }
}
