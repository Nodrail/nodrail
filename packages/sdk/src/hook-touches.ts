// Which repository paths a call changes, reported to the control plane as
// digests so it can see two active runs heading for the same files, and the
// path locks (`exclusive_paths`) those paths fall under, matched here: only
// lock ids and sha256 digests of repository-relative paths are ever sent.
import { createHash } from "node:crypto";
import { z } from "zod";
import { patchHeaders } from "./actions.ts";
import {
  COORDINATION_NEEDS_CONNECTION,
  locksFor,
  pathLockReason,
} from "./coordination-rules.ts";
import type { RemoteConfig } from "./evidence-remote.ts";
import { parseEvent } from "./local-hook.ts";
import { fullPath, relativePath } from "./paths.ts";
import { pathLocksOf, runLimitsOf, type PolicyDocument } from "./policies.ts";
import { git, runKey, type Environment } from "./run-key.ts";
import { sessionRef } from "./session-ref.ts";

/** Most path digests one report carries, and most lock ids. */
export const MAX_TOUCHED_PATHS = 50;
export const MAX_TOUCH_LOCKS = 20;
/** How long the hook waits for the control plane before it gives up. */
const TIMEOUT_MS = 3_000;

const text = (value: unknown) =>
  typeof value === "string" && value.trim() ? value : null;

/** The raw paths a file-changing call names, or null for any other call. */
function namedPaths(event: Record<string, unknown>): string[] | null {
  const input = event.tool_input as Record<string, unknown> | undefined;
  if (typeof input !== "object" || input === null) return null;
  switch (event.tool_name) {
    case "Edit":
    case "Write":
    case "MultiEdit": {
      const path = text(input.file_path);
      return path ? [path] : [];
    }
    case "NotebookEdit": {
      const path = text(input.notebook_path);
      return path ? [path] : [];
    }
    case "apply_patch": {
      const patch = text(input.command) ?? text(input.patch);
      if (!patch) return [];
      const { changes, moves } = patchHeaders(patch);
      return [...changes.map((change) => change.path), ...moves];
    }
    default:
      return null;
  }
}

/**
 * The repository-relative POSIX paths a file-changing call (Edit, Write,
 * MultiEdit, NotebookEdit, apply_patch) touches, or null for any other
 * call. A path outside the repository, or with no repository, is left out:
 * it can't overlap another run's work there.
 */
export function touchedPaths(event: Record<string, unknown>): string[] | null {
  const raw = namedPaths(event);
  if (raw === null) return null;
  const cwd = text(event.cwd);
  if (!cwd || !raw.length) return [];
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  const root = top ? fullPath(top, null) : null;
  if (!root) return [];
  const paths = new Set<string>();
  for (const name of raw) {
    const absolute = fullPath(name.trim(), cwd);
    const relative = absolute ? relativePath(root, absolute) : null;
    if (relative) paths.add(relative.split(/[\\/]+/).join("/"));
  }
  return [...paths];
}

/** A path's digest as the control plane stores it: 64 hex characters. */
export const pathDigest = (path: string) =>
  createHash("sha256").update(path).digest("hex");

const touchReply = z.object({
  locks: z.array(
    z.object({
      id: z.string(),
      state: z.enum(["granted", "held"]),
      holder_run: z.string().nullable(),
    }),
  ),
});

const unavailable =
  "Nodrail: the control plane could not confirm this run's path locks, so this change is blocked. Restore connectivity, then retry.";

/** Where the touches go, when the hook is connected. */
export type TouchTarget = RemoteConfig | null | undefined;

/** What coordination says about one call before the rules run. */
export type Coordination = {
  /** The call is denied whatever the rules say: no connection to enforce with. */
  refusal?: string;
  /** Another active run holds a lock on a path this call changes. */
  held?: string;
};

/**
 * Run limits and path locks for one PreToolUse call. Without a control
 * plane every call a run limit covers, and every change a path lock covers,
 * is denied. Connected, a file change reports its paths' digests and asks
 * for the locks they fall under; a lock another run holds denies the call,
 * and so does no answer when there are locks to ask for. Without locks an
 * unanswered report changes nothing: overlaps are only reported.
 */
export async function coordinationFor(
  stdin: string,
  input: {
    document: PolicyDocument;
    target: TouchTarget;
    env: Environment;
  },
): Promise<Coordination> {
  const event = parseEvent(stdin) as Record<string, unknown> | null;
  if (event?.hook_event_name !== "PreToolUse") return {};
  const { document, target, env } = input;
  const locks = pathLocksOf(document);
  const limited = runLimitsOf(document).length > 0;
  if (!target) {
    if (limited)
      return { refusal: `Nodrail: ${COORDINATION_NEEDS_CONNECTION}.` };
    if (!locks.length) return {};
  }
  let paths: string[] | null;
  try {
    paths = touchedPaths(event);
  } catch (error) {
    // Without the repository, a locked path can't be told from another.
    return locks.length
      ? {
          refusal: `Nodrail: ${(error as Error).message} So this change is blocked.`,
        }
      : {};
  }
  if (!paths?.length) return {};
  const matched = locksFor(locks, paths);
  if (!target)
    return matched.length
      ? { refusal: `Nodrail: ${COORDINATION_NEEDS_CONNECTION}.` }
      : {};
  return report(target, event, env, {
    paths: paths.slice(0, MAX_TOUCHED_PATHS).map(pathDigest),
    locks: matched.slice(0, MAX_TOUCH_LOCKS).map((lock) => lock.id),
  });
}

async function report(
  target: RemoteConfig,
  event: Record<string, unknown>,
  env: Environment,
  body: { paths: string[]; locks: string[] },
): Promise<Coordination> {
  const fail = () => (body.locks.length ? { refusal: unavailable } : {});
  const session = text(event.session_id);
  const cwd = text(event.cwd);
  let run: string | null = null;
  try {
    run = cwd && session ? runKey(cwd, session, env, { pin: false }) : null;
  } catch {
    return fail();
  }
  if (!run || !session) return fail();
  try {
    const response = await (target.fetch ?? fetch)(
      `${target.url}/api/v1/runtime/touches`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${target.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ run, session: sessionRef(session), ...body }),
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    );
    if (!response.ok) return fail();
    const reply = touchReply.parse(await response.json());
    for (const id of body.locks) {
      const lock = reply.locks.find((item) => item.id === id);
      if (!lock) return fail();
      if (lock.state === "held")
        return { held: pathLockReason({ id, holder: lock.holder_run }) };
    }
    return {};
  } catch {
    return fail();
  }
}
