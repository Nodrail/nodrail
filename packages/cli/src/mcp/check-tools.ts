// `nodrail mcp --allow-checks`: the check runner, an adapter that runs a
// check the project's locked nodrail.yaml declares and records what it
// observed as runtime-observed evidence. It runs each check in a clean copy
// of the observed revision (check-copy.ts) and kills the check's whole
// process tree (check-process.ts). It observes `{ exit_code, started_at,
// finished_at, isolation }` and gives a run no meaning of its own: the
// team's contract decides what is valid, and a gate's `where` what counts.
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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
import { declaredChecks } from "@nodrail/sdk/yaml";
import { parse } from "yaml";
import { z } from "zod";
import { contractOf } from "../commands/evidence-shared.ts";
import { policyHere } from "../commands/policy-here.ts";
import {
  checkResult,
  isolationOf,
  type CheckConfig,
  type CheckObservation,
} from "../project/check-result.ts";
import {
  LOCK_FILE,
  MANIFEST_FILE,
  readLock,
  sha256,
} from "../project/lockfile.ts";
import {
  cleanCopy,
  insideTree,
  workTreeTop,
  type CleanCopy,
} from "./check-copy.ts";
import { runProcess, type ProcessRun } from "./check-process.ts";
import { answer, refused, type LocalOptions } from "./results.ts";

const checkName = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);

/** The variables a check sees: enough to find programs and a temp folder. */
const PASSED_ENV = [
  "PATH",
  "Path",
  "SystemRoot",
  "ComSpec",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "CI",
];

/**
 * One project file as it is on disk, or null when it isn't there. Refused
 * when it is a link or resolves outside the work tree: what the checks run
 * must be the file the repository tracks.
 */
function projectFile(root: string, top: string, name: string): string | null {
  const path = join(root, name);
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (stat.isSymbolicLink())
    throw new Error(
      `--allow-checks refuses ${name}: it is a link. Commit the file itself.`,
    );
  if (!stat.isFile() || !insideTree(top, realpathSync(path)))
    throw new Error(
      `--allow-checks refuses ${name}: it isn't a file inside the git work tree.`,
    );
  return readFileSync(path, "utf8");
}

/** The manifest and lock as they are now, checked to be the project's own. */
function readLocked(root: string) {
  const top = workTreeTop(root);
  if (!top)
    throw new Error(
      "--allow-checks needs a git work tree: a check's result is bound to its revision.",
    );
  const manifest = projectFile(root, top, MANIFEST_FILE);
  const lockText = projectFile(root, top, LOCK_FILE);
  return { manifest, lockText };
}

/**
 * The declared checks, each with its pinned contract, from a locked
 * project whose nodrail.yaml is the one its lock recorded.
 */
function prepareChecks(root: string, home: string) {
  const { manifest, lockText } = readLocked(root);
  const lock = lockText === null ? null : readLock(lockText);
  if (manifest === null || lock === null)
    throw new Error(
      "--allow-checks needs a locked Nodrail project in the server's working directory.",
    );
  if (typeof lock === "string") throw new Error(lock);
  // The checks run what nodrail.yaml says only as the lock recorded it.
  if (sha256(manifest) !== lock.manifest.sha256)
    throw new Error(
      `--allow-checks refuses to start: ${MANIFEST_FILE} changed since it was locked. Review the change and run \`nodrail policy lock\`.`,
    );
  const checks = declaredChecks.parse(parse(manifest)?.checks ?? {});
  const policy = policyHere({ cwd: root, home, proposed: { manifest, lock } });
  const available = new Map(
    Object.entries(checks).map(([name, check]) => {
      // Validated against the team's contract when it runs: one that refuses
      // a result records it as invalid evidence, which meets no gate.
      const contract = contractOf(policy, name, "runtime-observed");
      return [name, { check, contract }] as const;
    }),
  );
  return { available, manifest, lockText };
}

type Selected = {
  check: CheckConfig;
  contract: ReturnType<typeof contractOf>;
};

const envOf = (local: LocalOptions) =>
  Object.fromEntries(
    PASSED_ENV.flatMap((key) =>
      local.env[key] === undefined ? [] : [[key, local.env[key]!]],
    ),
  );

/** What the agent gets back of a process: its code and the end of its output. */
const shown = (run: ProcessRun) => ({
  exit_code: run.code,
  timed_out: run.timedOut,
  output: run.output,
});

/**
 * Runs the check's setup in the copy, if it declares one: why the check
 * can't run after it, or null when it can.
 */
async function prepareCopy(
  name: string,
  check: CheckConfig,
  copy: CleanCopy,
  env: Record<string, string>,
) {
  if (!check.setup) return null;
  const setup = await runProcess({
    argv: check.setup.command,
    cwd: copy.cwd,
    env,
    timeoutMs: check.setup.timeout_seconds * 1000,
  });
  if (setup.code !== 0 || setup.timedOut)
    return {
      check: name,
      recorded: false,
      reason: "The check's setup didn't finish; the check didn't run.",
      setup: shown(setup),
    };
  // Setup writes only what git ignores; anything else changes the work.
  if (!copy.unchanged())
    return {
      check: name,
      recorded: false,
      reason:
        "The check's setup changed tracked or untracked files in the copy, so the check wouldn't be about this revision. Make setup write only ignored files.",
    };
  return null;
}

/** The event for what the check observed, its value validated by the team's contract. */
function eventOf(
  name: string,
  selected: Selected,
  observed: CheckObservation,
  revision: string,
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
    // The copy was at this revision when the check started in it.
    subject: { kind: "revision", digest: revision },
    observed,
    validation: valid
      ? { state: "valid", issues: [] }
      : { state: "invalid", issues: result.issues },
    value: valid ? result.value : null,
  };
}

async function executeCheck(input: {
  name: string;
  selected: Selected;
  local: LocalOptions;
  ledger: string;
}) {
  const { name, selected, local, ledger } = input;
  const { check } = selected;
  const env = envOf(local);
  let copy: CleanCopy;
  try {
    copy = cleanCopy(local.cwd);
  } catch (error) {
    return {
      check: name,
      recorded: false,
      reason: `The check can't run in a clean copy of this revision: ${(error as Error).message}.`,
    };
  }
  try {
    const refusal = await prepareCopy(name, check, copy, env);
    if (refusal) return refusal;
    const startedAt = new Date().toISOString();
    const run = await runProcess({
      argv: check.command,
      cwd: copy.cwd,
      env,
      timeoutMs: check.timeout_seconds * 1000,
    });
    const observed: CheckObservation = {
      exit_code: run.code,
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      isolation: isolationOf(check),
    };
    const event = eventOf(name, selected, observed, copy.revision);
    recordEvidence(ledger, event);
    return {
      event: event.event,
      check: name,
      recorded: true,
      revision: copy.revision,
      observed,
      validation: event.validation,
      timed_out: run.timedOut,
      // The end of its output, redacted, for this answer only.
      output: run.output,
    };
  } finally {
    copy.remove();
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

  const ledger = ledgerDirectory(local.cwd, local.env);
  const unchanged = () => {
    try {
      const current = readLocked(local.cwd);
      return current.manifest === manifest && current.lockText === lockText;
    } catch {
      return false;
    }
  };
  let running = false;
  server.registerTool(
    "nodrail_run_check",
    {
      description: `Run a configured local check in a clean copy of the current revision and record what it observed (exit code, times, isolation) as runtime-observed evidence for this revision. Answers with the end of its output. Available checks: ${[...available.keys()].join(", ")}.`,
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
      if (!unchanged())
        return refused(
          "The project's manifest or lock changed. Restart the check server after reviewing the changes.",
        );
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
