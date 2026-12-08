// What `nodrail evidence submit` and `nodrail outcome submit` share: both
// run in a GitHub Actions job, ask Actions for an OIDC token whose audience
// is the workspace (`<url>/w/<workspace>`), and post a JSON body with it,
// retrying the same body while the control plane can't be reached. Nothing
// here is a Nodrail token.
import { isUuid } from "../api.ts";
import { CliError, UsageError, type Io } from "../io.ts";

/** Exit codes of a submission: stored, refused, control plane not reached. */
export const SUBMIT_EXIT = { stored: 0, rejected: 3, unreachable: 4 } as const;

/** Waits between attempts; each retry sends the same body. */
const RETRY_DELAYS_MS = [1000, 3000];

/** The OIDC token GitHub Actions issues this job for `audience`. */
export async function actionsToken(
  io: Io,
  audience: string,
  fetcher: typeof fetch,
  timeoutMs?: number,
) {
  const url = io.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const token = io.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !token)
    throw new CliError(
      "No GitHub Actions OIDC token here: run this in a GitHub Actions job with `permissions: id-token: write`.",
    );
  const target = new URL(url);
  target.searchParams.set("audience", audience);
  let response: Response;
  try {
    response = await fetcher(target, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
  } catch (error) {
    throw new CliError(
      `GitHub Actions didn't issue an OIDC token: ${(error as Error).message}`,
    );
  }
  const body = (await response.json().catch(() => null)) as {
    value?: unknown;
  } | null;
  if (!response.ok || typeof body?.value !== "string" || !body.value)
    throw new CliError(
      `GitHub Actions didn't issue an OIDC token (HTTP ${response.status}). Does the job have \`permissions: id-token: write\`?`,
    );
  return body.value;
}

/** The workspace id and environment, from flags or the job's env. */
export function submitTarget(
  values: { workspace?: string; environment?: string },
  io: Io,
) {
  const workspace = values.workspace ?? io.env.NODRAIL_WORKSPACE;
  const environment = values.environment ?? io.env.NODRAIL_ENVIRONMENT;
  if (!workspace || !isUuid(workspace))
    throw new UsageError(
      "--workspace (or NODRAIL_WORKSPACE) must be the workspace's id, a UUID.",
    );
  if (!environment)
    throw new UsageError(
      "-e (or NODRAIL_ENVIRONMENT) names the environment to submit to.",
    );
  return { workspace, environment };
}

/** One attempt: the answer, or why the control plane couldn't be reached. */
async function attempt(
  fetcher: typeof fetch,
  url: string,
  jwt: string,
  body: string,
): Promise<Response | string> {
  try {
    const response = await fetcher(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwt}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body,
      redirect: "error",
    });
    // Worth another try: the server or GitHub's keys were busy.
    if (response.status >= 500 || response.status === 429)
      return `HTTP ${response.status}`;
    return response;
  } catch (error) {
    return (error as Error).message;
  }
}

/**
 * Posts `body` to `url` with the job's token, retrying the same body: the
 * answer, or why the last attempt didn't reach the control plane.
 */
export async function postWithRetries(
  io: Io,
  post: { url: string; jwt: string; body: string },
): Promise<Response | { unreachable: string }> {
  const fetcher = io.fetch ?? fetch;
  let last = "";
  for (const delay of [...RETRY_DELAYS_MS, null]) {
    const response = await attempt(fetcher, post.url, post.jwt, post.body);
    if (typeof response !== "string") return response;
    last = response;
    if (delay !== null) await io.sleep(delay);
  }
  return { unreachable: last };
}

/** A refusal's code and request id; never a value. */
export type Refusal = { error?: { code?: string; request_id?: string } };

/** Why the control plane refused, by its code. */
export function refusedText(
  what: string,
  status: number,
  answer: Refusal | null,
) {
  const code = answer?.error?.code ?? `HTTP_${status}`;
  const request = answer?.error?.request_id;
  return `nodrail: Cloud refused ${what}: ${code}${request ? ` (request ${request})` : ""}.`;
}
