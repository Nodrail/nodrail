// Evidence for the hook's decision (version 4): local runtime-observed
// events from the ledger folder, and Cloud's answers for externally
// verified ones. Cloud is asked only about requirements of gates that cover
// this call and aren't met here, all at once, before the decision; the
// decision itself stays synchronous under the run lock.
import { nonEmptyText } from "./actions.ts";
import { readEvidence, type EvidenceEvent } from "./evidence.ts";
import {
  readRemoteConfig,
  remoteStatuses,
  type RemoteAsk,
  type RemoteConfig,
} from "./evidence-remote.ts";
import { currentKeys } from "./hook-keys.ts";
import { sharedKeys, type KeyValues } from "./keys.ts";
import { ledgerDirectory, runKey, type Environment } from "./ledger.ts";
import {
  judgeToolCall,
  parseEvent,
  type LocalHookOptions,
} from "./local-hook.ts";
import { evidenceOf, isAccountable, type PolicyDocument } from "./policies.ts";
import { keysOf } from "./policy-schema.ts";
import { subjectReader } from "./run-steps.ts";
import {
  byHistory,
  localOnly,
  type EvidenceReader,
  type RemoteStatus,
} from "./run-evidence.ts";
import type { EvidenceNeed } from "./accountable-document.ts";

const hasEvidence = (document: PolicyDocument) =>
  isAccountable(document) &&
  document.gates.some((gate) => evidenceOf(gate).length > 0);

/** Local events, read at most once per evidence. */
function localReader(ledger: string | null) {
  const read = new Map<string, EvidenceEvent[]>();
  return (name: string) => {
    if (!ledger) return [];
    let events = read.get(name);
    if (!events) {
      try {
        events = readEvidence(ledger, name);
      } catch {
        events = [];
      }
      read.set(name, events);
    }
    return events;
  };
}

/** The `--evidence` file and NODRAIL_TOKEN, or null: then only local evidence counts. */
function configOf(file: string | undefined, env: Environment) {
  if (!file) return null;
  try {
    return readRemoteConfig(file, env);
  } catch {
    return null;
  }
}

function ledgerOf(cwd: string, env: Environment) {
  try {
    return ledgerDirectory(cwd, env);
  } catch {
    return null;
  }
}

/**
 * The unmet evidence requirements Cloud may answer: those of the gates
 * that cover the call, except one that reads by key, age or count what
 * only this machine records.
 */
export const remoteAsks = (
  gates: readonly {
    id: string;
    applies: boolean;
    evidence?: { index: number; need: EvidenceNeed }[];
  }[],
) =>
  gates.flatMap((gate) =>
    gate.applies
      ? (gate.evidence ?? []).flatMap(({ index, need }) =>
          localOnly(need) ? [] : [{ gate: gate.id, index, need }],
        )
      : [],
  );

/**
 * The evidence reader for one hook call, or null when the rules have no
 * evidence requirement. Never throws: what can't be read is unmet.
 */
export async function hookEvidence(
  stdin: string,
  options: LocalHookOptions,
  input: { env: Environment; file?: string; config?: RemoteConfig | null },
): Promise<EvidenceReader | null> {
  if (!hasEvidence(options.document)) return null;
  const event = parseEvent(stdin);
  const cwd = nonEmptyText(event?.cwd) ?? process.cwd();
  const ledger = ledgerOf(cwd, input.env);
  const local = localReader(ledger);
  const found = new Map<string, { status: RemoteStatus; value?: string }>();
  const reader: EvidenceReader = {
    local,
    // An answer counts only for the key value it was asked about.
    remote: (gate, index, value) => {
      const answer = found.get(`${gate}#${index}`);
      return answer && answer.value === value ? answer.status : null;
    },
  };
  const config =
    input.config === undefined ? configOf(input.file, input.env) : input.config;
  if (!config || !ledger || event?.hook_event_name !== "PreToolUse")
    return reader;
  const revision = subjectReader(options.document, cwd);
  // Which gates cover this call, and which of their evidence isn't met here.
  const { decision } = judgeToolCall(stdin, {
    ...options,
    run: null,
    observe: null,
    report: null,
    evidence: reader,
    subject: revision,
  });
  const unmet = remoteAsks(decision?.gates ?? []);
  if (!unmet.length) return reader;
  const keys = keysAsked(unmet, { event, cwd, env: input.env, ...options });
  const asks = unmet.flatMap(({ gate, index, need }): RemoteAsk[] => {
    if (need.subject !== "revision") {
      const value = keys[need.subject.slice("key.".length)];
      return value ? [{ gate, index, value, history: true }] : [];
    }
    const subject = revision?.();
    return subject ? [{ gate, index, subject, history: byHistory(need) }] : [];
  });
  const answers = await remoteStatuses(config, asks, {
    ledger,
    now: options.now,
  });
  for (const { gate, index, value } of asks) {
    const status = answers.get(`${gate}#${index}`);
    if (status) found.set(`${gate}#${index}`, { status, value });
  }
  return reader;
}

/**
 * This run's values of the keys the requirements read, as the call will
 * find them pinned; only those declared `share: cloud`, which may leave the
 * machine. None when the run can't be named: the requirement stays unmet.
 */
function keysAsked(
  asks: readonly { need: EvidenceNeed }[],
  call: {
    event: Record<string, unknown>;
    cwd: string;
    env: Environment;
    document: PolicyDocument;
  },
): KeyValues {
  if (!asks.some(({ need }) => need.subject !== "revision")) return {};
  const keys = keysOf(call.document);
  try {
    const run = runKey(
      call.cwd,
      nonEmptyText(call.event.session_id),
      call.env,
      { pin: false },
    );
    return run
      ? sharedKeys(currentKeys(call.cwd, run, call.env, keys), keys)
      : {};
  } catch {
    return {};
  }
}
