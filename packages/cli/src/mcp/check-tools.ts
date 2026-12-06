import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  checkValue,
  PAYLOAD_BYTES,
  projectShape,
} from "@nodrail/sdk/contracts";
import {
  ledgerDirectory,
  recordEvidence,
  type EvidenceEvent,
} from "@nodrail/sdk/ledger";
import { workRevision } from "@nodrail/sdk/revision";
import { declaredChecks } from "@nodrail/sdk/yaml";
import { parse } from "yaml";
import { z } from "zod";
import { contractOf } from "../commands/evidence-shared.ts";
import { policyHere } from "../commands/policy-here.ts";
import { readProject } from "../project/project.ts";
import { spawn } from "../spawn.js";
import { answer, refused, type LocalOptions } from "./results.ts";

const checkName = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);
type Config = z.infer<typeof declaredChecks>[string];

/**
 * What a check's run is recorded as: its status, and its exit code where the
 * contract declares one. A contract that only accepts `status: passed`
 * still loads: a failure then records as invalid evidence, which, like a
 * valid `failed`, never meets a requirement.
 */
function checkResult(
  contract: ReturnType<typeof contractOf>,
  code: number,
): Record<string, unknown> {
  const status = code === 0 ? "passed" : "failed";
  return Object.hasOwn(contract.shape.properties, "exit_code")
    ? { status, exit_code: code }
    : { status };
}

function prepareChecks(
  project: ReturnType<typeof readProject>,
  cwd: string,
  home: string,
) {
  if (!project.manifest || !project.lock)
    throw new Error(
      "--allow-checks needs a locked Nodrail project in the server's working directory.",
    );
  const checks = declaredChecks.parse(parse(project.manifest)?.checks ?? {});
  const policy = policyHere({ cwd, home });
  return new Map(
    Object.entries(checks).map(([name, check]) => {
      const contract = contractOf(policy, name, "runtime-observed");
      const passed = checkValue(
        contract.shape,
        checkResult(contract, 0),
        PAYLOAD_BYTES.evidence,
      );
      if (passed.state !== "valid")
        throw new Error(
          `The evidence contract for ${name} must accept { status: passed }, with exit_code: integer if it declares one.`,
        );
      return [name, { check, contract }] as const;
    }),
  );
}

async function executeCheck(input: {
  name: string;
  selected: ReturnType<typeof prepareChecks> extends Map<string, infer V>
    ? V
    : never;
  local: LocalOptions;
  unchanged: () => boolean;
  ledger: string;
}) {
  const { name, selected, local, unchanged, ledger } = input;
  const before = workRevision(local.cwd);
  const startedAt = new Date().toISOString();
  const code = await runCommand(selected.check, local);
  const finishedAt = new Date().toISOString();
  const after = workRevision(local.cwd);
  const subject =
    before !== null && before === after && unchanged()
      ? { kind: "revision" as const, digest: before }
      : null;
  const status = code === 0 ? "passed" : "failed";
  const result = checkValue(
    selected.contract.shape,
    checkResult(selected.contract, code),
    PAYLOAD_BYTES.evidence,
  );
  const valid = result.state === "valid";
  const event: EvidenceEvent = {
    type: "evidence.recorded",
    event: randomUUID(),
    evidence: name,
    contract: selected.contract.contract,
    projection: projectShape(selected.contract.shape).digest,
    producer: { class: "runtime-observed", id: "runtime:check" },
    subject,
    observed: {
      exit_code: code,
      started_at: startedAt,
      finished_at: finishedAt,
    },
    validation: valid
      ? { state: "valid", issues: [] }
      : { state: "invalid", issues: result.issues },
    value: valid ? result.value : null,
  };
  recordEvidence(ledger, event);
  return {
    event: event.event,
    check: name,
    status: !subject ? "revision-changed" : status,
    exit_code: code,
    revision: subject?.digest ?? null,
  };
}

function runCommand(check: Config, local: LocalOptions) {
  const [command, ...args] = check.command;
  const env = Object.fromEntries(
    [
      "PATH",
      "Path",
      "SystemRoot",
      "ComSpec",
      "TEMP",
      "TMP",
      "TMPDIR",
      "LANG",
      "CI",
    ].flatMap((key) =>
      local.env[key] === undefined ? [] : [[key, local.env[key]]],
    ),
  );
  return new Promise<number>((resolve) => {
    const child = spawn(command!, args, {
      cwd: local.cwd,
      env,
      stdio: "ignore",
      shell: false,
      timeout: check.timeout_seconds * 1000,
      killSignal: "SIGKILL",
    });
    child.once("error", () => resolve(127));
    child.once("close", (code) => resolve(code ?? 128));
  });
}

/** Enabled by the person launching MCP. Tool arguments can only select a check. */
export function registerCheckTools(
  server: McpServer,
  local: LocalOptions,
  home = homedir(),
) {
  const project = readProject(local.cwd);
  const available = prepareChecks(project, local.cwd, home);
  if (!available.size) return;

  const ledger = ledgerDirectory(local.cwd, local.env);
  const unchanged = () => {
    const current = readProject(local.cwd);
    return (
      current.manifest === project.manifest &&
      current.lockText === project.lockText
    );
  };
  let running = false;
  server.registerTool(
    "nodrail_run_check",
    {
      description: `Run a configured local check and record runtime-observed evidence for this revision. Available checks: ${[...available.keys()].join(", ")}.`,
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
          return await executeCheck({
            name,
            selected,
            local,
            unchanged,
            ledger,
          });
        } finally {
          running = false;
        }
      });
    },
  );
}
