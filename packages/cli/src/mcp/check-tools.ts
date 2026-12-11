// `nodrail mcp --allow-checks`: the check runner, an adapter that runs a
// check the project's committed, locked nodrail.yaml declares
// (check-project.ts) and records what it observed as runtime-observed
// evidence. It runs each check in a copy of the observed revision built
// from git's raw objects (check-copy.ts), and kills the check's process
// tree on timeout (check-process.ts). It observes `{ exit_code, started_at,
// finished_at, definition }` and gives a run no meaning of its own: the
// team's contract decides what is valid, and a gate's `where` what counts.
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  checkValue,
  PAYLOAD_BYTES,
  projectShape,
} from "@nodrail/sdk/contracts";
import {
  CHECK_PRODUCER,
  ledgerDirectory,
  recordEvidence,
  type EvidenceEvent,
} from "@nodrail/sdk/ledger";
import { z } from "zod";
import {
  checkResult,
  type CheckConfig,
  type CheckObservation,
} from "../project/check-result.ts";
import {
  keySubject,
  keyVariable,
  subjectKey,
} from "../contracts/key-subject.ts";
import { cleanCopy, type CleanCopy } from "./check-copy.ts";
import { checksRoot, sweepCopies } from "./check-files.ts";
import { runProcess, type ProcessRun } from "./check-process.ts";
import { prepareChecks, readLocked, type Selected } from "./check-project.ts";
import { answer, refused, type LocalOptions } from "./results.ts";

const checkName = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);

/**
 * The variables a check and its setup see: enough to find programs, a home
 * and a temp folder, and on Windows the profile folders package managers
 * keep their stores in. Nothing else of the server's environment.
 */
export const PASSED_ENV = [
  "PATH",
  "Path",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "SystemRoot",
  "ComSpec",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "CI",
];

/**
 * The check's environment: the passed variables, and git told to look no
 * higher than the checks folder, so git in a check never finds a
 * repository above its copy.
 */
const envOf = (local: LocalOptions, copy: CleanCopy, about: Subject) => ({
  ...Object.fromEntries(
    PASSED_ENV.flatMap((key) =>
      local.env[key] === undefined ? [] : [[key, local.env[key]!]],
    ),
  ),
  GIT_CEILING_DIRECTORIES: copy.ceiling,
  // A check about a key reads the run's value here, never from the agent.
  ...(about?.kind === "key" ? { [keyVariable(about.key)]: about.value } : {}),
});

/** A key the check's result is about, or null for the revision. */
type Subject = EvidenceEvent["subject"];

/** Keeps the kill for shutdown, and the group in the copy's marker for a sweep. */
const tracking =
  (run: { kill?: () => void; copy: CleanCopy }) =>
  (kill: () => void, pid: number | undefined) => {
    run.kill = kill;
    if (pid !== undefined && process.platform !== "win32") run.copy.group(pid);
  };

/** What runs now, so a server that shuts down takes it down too. */
const active = new Set<{ kill?: () => void; copy?: CleanCopy }>();
let watching = false;
function stopOnShutdown() {
  if (watching) return;
  watching = true;
  const stop = () => {
    for (const run of active) {
      run.kill?.();
      run.copy?.remove();
    }
    active.clear();
  };
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.once(signal, () => {
      stop();
      process.exit(128 + (signal === "SIGINT" ? 2 : 15));
    });
  // A stdio server ends when its client closes stdin.
  process.stdin.once("close", stop);
  process.once("exit", stop);
}

/** What the agent gets back of a process: its code and the end of its output. */
const shown = (run: ProcessRun) => ({
  exit_code: run.code,
  timed_out: run.timedOut,
  output: run.output,
});

const notRecorded = (check: string, reason: string, extra = {}) => ({
  check,
  recorded: false,
  reason,
  ...extra,
});

/**
 * Runs the check's setup in the copy, if it declares one: why the check
 * can't run after it, or null when it can.
 */
async function runSetup(
  name: string,
  check: CheckConfig,
  run: { kill?: () => void; copy: CleanCopy },
  env: Record<string, string>,
) {
  if (!check.setup) return null;
  const setup = await runProcess({
    argv: check.setup.command,
    cwd: run.copy.cwd,
    env,
    timeoutMs: check.setup.timeout_seconds * 1000,
    started: tracking(run),
  });
  if (setup.code !== 0 || setup.timedOut)
    return notRecorded(
      name,
      "The check's setup didn't finish; the check didn't run.",
      { setup: shown(setup) },
    );
  const changed = await run.copy.verify();
  return changed
    ? notRecorded(
        name,
        `The check's setup changed the revision's files (${changed}), so the check wouldn't be about this revision. Setup may only add files.`,
      )
    : null;
}

/** The event for what the check observed, its value validated by the team's contract. */
function eventOf(
  name: string,
  selected: Selected,
  observed: CheckObservation,
  subject: NonNullable<Subject>,
): EvidenceEvent {
  const { check, contract } = selected;
  const result = checkValue(
    contract.shape,
    checkResult(contract, check, observed),
    PAYLOAD_BYTES.evidence,
  );
  const valid = result.state === "valid";
  return {
    type: "evidence.recorded",
    event: randomUUID(),
    evidence: name,
    contract: contract.contract,
    projection: projectShape(contract.shape).digest,
    producer: { class: "runtime-observed", id: CHECK_PRODUCER },
    // The copy held this revision's files before and after the check ran,
    // or the result is about the run's key value.
    subject,
    observed,
    validation: valid
      ? { state: "valid", issues: [] }
      : { state: "invalid", issues: result.issues },
    value: valid ? result.value : null,
  };
}

async function runInCopy(
  { name, selected, local, ledger }: Request,
  run: { kill?: () => void; copy: CleanCopy },
  about: Subject,
) {
  const { check } = selected;
  const env = envOf(local, run.copy, about);
  const refusal = await runSetup(name, check, run, env);
  if (refusal) return refusal;
  const startedAt = new Date().toISOString();
  const ran = await runProcess({
    argv: check.command,
    cwd: run.copy.cwd,
    env,
    timeoutMs: check.timeout_seconds * 1000,
    started: tracking(run),
  });
  const finishedAt = new Date().toISOString();
  // A file of the revision changed while it ran: the result isn't about it.
  const changed = await run.copy.verify();
  if (changed)
    return notRecorded(
      name,
      `The revision's files changed in the copy while the check ran (${changed}), so its result isn't about this revision. A check may add files, not change them.`,
      shown(ran),
    );
  const observed: CheckObservation = {
    exit_code: ran.code,
    started_at: startedAt,
    finished_at: finishedAt,
    definition: selected.definition,
  };
  const event = eventOf(
    name,
    selected,
    observed,
    about ?? { kind: "revision", digest: run.copy.revision },
  );
  recordEvidence(ledger, event);
  return {
    event: event.event,
    check: name,
    recorded: true,
    revision: run.copy.revision,
    observed,
    validation: event.validation,
    timed_out: ran.timedOut,
    // The end of its output, redacted, for this answer only.
    output: ran.output,
  };
}

/** The run's key value a `subject: none` check's result is about, else null. */
function aboutKey(name: string, selected: Selected, local: LocalOptions) {
  const key = subjectKey(selected.contract.subject);
  if (selected.check.subject !== "none") return null;
  if (!key)
    throw new Error(
      `${name} has subject: none, but its evidence is about ${selected.contract.subject}; declare subject: key.<name> on the evidence.`,
    );
  return keySubject(local, readLocked(local.cwd).manifest, {
    evidence: name,
    key,
  });
}

type Request = {
  name: string;
  selected: Selected;
  local: LocalOptions;
  ledger: string;
};

async function executeCheck(request: Request) {
  const { name, selected, local } = request;
  let about: Subject = null;
  try {
    about = aboutKey(name, selected, local);
  } catch (error) {
    return notRecorded(name, (error as Error).message);
  }
  const run: { kill?: () => void; copy?: CleanCopy } = {};
  active.add(run);
  try {
    try {
      // A check about a key still runs in a copy: never in the live checkout.
      run.copy = await cleanCopy(
        local.cwd,
        selected.check.subject === "commit" ? "commit" : "work",
      );
    } catch (error) {
      return notRecorded(
        name,
        `The check can't run in a copy of this revision: ${(error as Error).message}.`,
      );
    }
    return await runInCopy(request, run as { copy: CleanCopy }, about);
  } finally {
    active.delete(run);
    // Best effort: a copy left behind is swept at the next start.
    run.copy?.remove();
  }
}

/** Enabled by the person launching MCP. Tool arguments can only select a check. */
export function registerCheckTools(
  server: McpServer,
  local: LocalOptions,
  home = homedir(),
) {
  const { available, manifest, lockText } = prepareChecks(local.cwd, home);
  if (!available.size) return;
  // Refuses, saying why, a checks folder a check could climb out of.
  checksRoot();
  sweepCopies();
  stopOnShutdown();

  const ledger = ledgerDirectory(local.cwd, local.env);
  /** Why the project is no longer the one the server started with, or null. */
  const changed = () => {
    try {
      const current = readLocked(local.cwd);
      return current.manifest === manifest && current.lockText === lockText
        ? null
        : "The project's manifest or lock changed. Restart the check server after reviewing the changes.";
    } catch (error) {
      return `${(error as Error).message} Restart the check server once it is fixed.`;
    }
  };
  let running = false;
  server.registerTool(
    "nodrail_run_check",
    {
      description: `Run a configured local check in a copy of the current revision and record what it observed (exit code, times, the check's definition) as runtime-observed evidence for this revision, or, for a check about a key, for this run's value of it. Answers with the end of its output. Available checks: ${[...available.keys()].join(", ")}.`,
      inputSchema: { name: checkName },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    ({ name }) => {
      const selected = available.get(name);
      if (!selected)
        return refused("This check is not configured for the current project.");
      if (running) return refused("A project check is already running.");
      const why = changed();
      if (why) return refused(why);
      return answer(async () => {
        running = true;
        try {
          return await executeCheck({ name, selected, local, ledger });
        } finally {
          running = false;
        }
      });
    },
  );
}
