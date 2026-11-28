// `nodrail evidence submit <name> --result <file>`: from a
// GitHub Actions job, externally verified evidence for Cloud. It asks
// Actions for an OIDC token whose audience is this workspace
// (`<url>/w/<workspace>`) and posts the value with it; Cloud checks the
// token against a verifier, ties the commit to the subject and validates
// the value against the published contract. Nothing here is a Nodrail
// token. Retries send the same body, which Cloud answers idempotently.
// Exit codes: 0 stored, 3 refused, 4 Cloud not reached.
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { checkValue, PAYLOAD_BYTES } from "@nodrail/sdk/contracts";
import { visible } from "../api.ts";
import { resolveUrl } from "../config.ts";
import { CliError, UsageError, type Io } from "../io.ts";
import { readBounded } from "../read-bounded.ts";
import {
  actionsToken,
  postWithRetries,
  refusedText,
  submitTarget,
  SUBMIT_EXIT,
  type Refusal,
} from "./ci-submit.ts";
import { contractOf, parseEvidenceArgs, short } from "./evidence-shared.ts";
import { policyHere } from "./policy-here.ts";

export { SUBMIT_EXIT };

/** The commit CI built: GITHUB_SHA, else HEAD. */
function commitOf(io: Io) {
  const sha = io.env.GITHUB_SHA?.trim();
  if (sha) return sha;
  const head = spawnSync("git", ["rev-parse", "--verify", "HEAD"], {
    cwd: io.cwd,
    encoding: "utf8",
  });
  if (head.status !== 0)
    throw new CliError("No commit: set GITHUB_SHA or run this in a checkout.");
  return head.stdout.trim();
}

type Values = ReturnType<typeof parseEvidenceArgs>["values"];

/** The workspace, environment and event key, from flags or the job's env. */
function target(values: Values, io: Io) {
  const key = values.key ?? "default";
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(key))
    throw new UsageError("--key is 1 to 64 letters, digits, dot, dash or _.");
  return { ...submitTarget(values, io), key };
}

/** The result file: one JSON object of at most 16 KiB. */
function readValue(io: Io, path: string) {
  const bytes = readBounded(resolve(io.cwd, path), PAYLOAD_BYTES.evidence);
  if (bytes === null) throw new CliError(`${path} is over 16 KiB.`);
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new CliError(`${path} isn't JSON.`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new CliError(`${path} must hold one JSON object.`);
  return value as Record<string, unknown>;
}

type Answer = Refusal & {
  id?: string;
  subject?: string;
  validation?: string;
  issues?: { path: string | null; code: string }[];
  replayed?: boolean;
};

/** What Cloud stored: the subject, validation state and issues by path. */
function storedText(name: string, answer: Answer | null) {
  const issues = answer?.issues?.length
    ? ` (${answer.issues.map((i) => `${i.path ?? "(value)"}: ${i.code}`).join(", ")})`
    : "";
  const replayed = answer?.replayed ? ", already stored" : "";
  return `Stored ${name} for ${short(answer?.subject)}: ${answer?.validation ?? "?"}${issues}${replayed}, event ${answer?.id ?? "?"}.`;
}

/** What Cloud said, to the person; the exit code. */
async function answered(
  response: Response,
  name: string,
  io: Io,
  json: boolean,
) {
  const answer = (await response.json().catch(() => null)) as Answer | null;
  if (!response.ok) {
    io.err(visible(refusedText(name, response.status, answer)));
    return SUBMIT_EXIT.rejected;
  }
  if (json) io.out(JSON.stringify(answer, null, 2));
  else io.out(visible(storedText(name, answer)));
  return SUBMIT_EXIT.stored;
}

export function parseSubmitArgs(rest: string[]) {
  const { values, positionals } = parseEvidenceArgs(rest);
  const [name, extra] = positionals;
  if (!name || extra !== undefined || !values.result)
    throw new UsageError(
      "Usage: nodrail evidence submit <name> --result <file> --workspace <id> -e <environment>",
    );
  return { name, values, result: values.result };
}

export async function submitEvidence(
  { name, values, result }: ReturnType<typeof parseSubmitArgs>,
  io: Io,
) {
  const { workspace, environment, key } = target(values, io);
  const document = policyHere({ cwd: io.cwd, home: io.home, ...values });
  const contract = contractOf(document, name, "externally-verified");
  const value = readValue(io, result);
  // Cloud validates again against the published contract; this says early.
  const checked = checkValue(contract.shape, value, PAYLOAD_BYTES.evidence);
  if (checked.state === "invalid")
    io.err(
      `nodrail: ${values.result} doesn't follow the ${name} contract (${checked.issues.map((i) => `${i.path}: ${i.code}`).join(", ")}); Cloud records it as invalid.`,
    );
  const url = resolveUrl(io.env, values.url);
  const fetcher = io.fetch ?? fetch;
  const jwt = await actionsToken(io, `${url}/w/${workspace}`, fetcher);
  const body = JSON.stringify({
    workspace,
    environment,
    evidence: name,
    event_key: key,
    commit: commitOf(io),
    contract: contract.contract,
    value,
  });
  const response = await postWithRetries(io, {
    url: `${url}/api/v1/evidence`,
    jwt,
    body,
  });
  if ("unreachable" in response) {
    io.err(
      visible(
        `nodrail: couldn't reach ${url} to submit ${name}: ${response.unreachable}.`,
      ),
    );
    return SUBMIT_EXIT.unreachable;
  }
  return answered(response, name, io, Boolean(values.json));
}
