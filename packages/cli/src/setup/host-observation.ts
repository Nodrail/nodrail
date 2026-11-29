import { join } from "node:path";
import {
  controlPlaneOrigin,
  hookCredential,
  readHookConnection,
} from "@nodrail/sdk/command-line";
import type { Io } from "../io.ts";
import { CONNECT_FILE } from "./connect.ts";
import { hostStatuses, observation, type Observation } from "./observe.ts";
import type { SetupPlan } from "./plan.ts";

/** Send only the public fields of an observation to the enrolled connection. */
export async function sendHostObservation(
  { home, env, fetch: send = fetch }: Pick<Io, "home" | "env" | "fetch">,
  root: string,
  record: Observation,
) {
  const settings = readHookConnection(join(root, CONNECT_FILE), true);
  if (settings.decide !== "cloud" || !settings.project_id) return;
  const credential = await hookCredential(settings, env, home);
  const url = controlPlaneOrigin(settings.url);
  const responses = await Promise.all(
    record.hosts.map((host) =>
      send(`${url}/api/v1/runtime/inventory`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${credential}`,
          "content-type": "application/json",
        },
        redirect: "error",
        signal: AbortSignal.timeout(3_000),
        body: JSON.stringify({
          host: host.host,
          agent: host.entry ?? undefined,
          applied_revision: host.revision.applied,
          locked_revision: host.revision.locked,
          in_step: record.inStep,
          activation: host.activation,
          drift: host.drift,
          unmanaged: host.unmanaged,
          ...(host.names
            ? {
                names: {
                  drift: host.names.drift
                    .slice(0, 20)
                    .map((name) => name.slice(0, 200)),
                  unmanaged: host.names.unmanaged
                    .slice(0, 20)
                    .map((name) => name.slice(0, 200)),
                },
              }
            : {}),
        }),
      }),
    ),
  );
  const failed = responses.find((response) => !response.ok);
  if (failed) throw await refusalOf(failed);
}

/**
 * The control plane answered and said no (4xx): what it refused, with its
 * error code, as against a control plane that could not be reached.
 */
export class InventoryRefused extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
  ) {
    super(
      `the control plane refused this machine's Inventory report (${status}${code ? ` ${code}` : ""})`,
    );
  }
}

/** A 4xx names the server's error code; anything else could not be reached. */
async function refusalOf(response: Response) {
  if (response.status < 400 || response.status >= 500)
    return new Error(`Inventory report failed (${response.status})`);
  const body = (await response.json().catch(() => null)) as {
    error?: { code?: unknown };
  } | null;
  const code = body?.error?.code;
  return new InventoryRefused(
    response.status,
    typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code) ? code : null,
  );
}

/** Apply reports the configured setup immediately; session starts refresh it. */
export async function reportAppliedHost(io: Io, root: string, plan: SetupPlan) {
  if (plan.connect?.decide !== "cloud" || plan.connect.credential) return;
  try {
    const statuses = await hostStatuses(
      { root, home: io.home, env: io.env },
      plan.runtime,
    );
    await sendHostObservation(
      io,
      root,
      observation(root, statuses, plan.observeNames),
    );
  } catch (error) {
    if (error instanceof InventoryRefused)
      return `Could not report this machine to Inventory: ${error.message}. Run nodrail apply again after upgrading nodrail or the control plane; if it is still refused, report it.`;
    return "Could not report this machine to Inventory. Run nodrail apply again when the control plane is reachable.";
  }
}
