import { NextResponse } from "next/server";
import { z } from "zod";
import {
  idempotencyKey,
  issueKey,
  policyDigest,
  runtimeAgent,
} from "@/contracts/v1/runtime";
import {
  heartbeatEvents,
  runKeyText,
  sessionRef,
} from "@/contracts/v1/coordination";
import { AppError, parseInput, type RuntimeContext } from "@/server/db/context";
import { coordinateRun } from "@/server/modules/coordination";
import { admissionId } from "@/server/modules/runtime/admission";
import { runtimeCaller } from "@/server/modules/runtime/caller";
import { readRuntimeBinding } from "@/server/modules/runtime/identity";
import {
  pinnedRevision,
  requirePolicyOwnership,
} from "@/server/modules/runtime/policy-revision";
import { noteSession } from "@/server/modules/usage/sessions";
import { runStop } from "@/server/modules/stops";
import { runtimeRoute } from "@/server/runtime-api";

export const GET = runtimeRoute("policy:read", async (context, { request }) => {
  const requested = parseInput(
    runtimeAgent,
    request.nextUrl.searchParams.get("agent") ?? undefined,
  );
  const query = request.nextUrl.searchParams;
  const call = parseInput(
    idempotencyKey.optional(),
    query.get("call") ?? undefined,
  );
  const place = readPlace(query);
  const digest = parseInput(
    policyDigest.nullable(),
    query.get("policy_digest"),
  );
  if (context.enrollmentProjectId) {
    await requirePolicyOwnership(context);
    const revision = parseInput(policyDigest, query.get("workspace_revision"));
    if (!digest || !(await pinnedRevision(context, digest, revision)))
      throw new AppError(
        "NOT_FOUND",
        "This policy and workspace revision are not published for the enrolled project. Run nodrail plan.",
      );
  }
  const caller = await runtimeCaller(context, requested);
  const { workspace, environment } = await readRuntimeBinding(context);
  const ran = await runAnswer(context, place, {
    call,
    digest,
    workspaceRevision: query.get("workspace_revision"),
    refused: caller.refusal !== null,
  });
  return NextResponse.json(
    {
      agent: caller.agent,
      ...(call ? { admission_id: admissionId(caller, call, digest) } : {}),
      paused: caller.refusal !== null,
      ...(caller.refusal
        ? { reason: caller.refusal, paused_agents: caller.pausedAgents }
        : {}),
      workspace,
      environment,
      project_id: context.enrollmentProjectId ?? null,
      ...ran,
    },
    {
      headers: { "cache-control": "private, no-store", vary: "Authorization" },
    },
  );
});

/**
 * The run and session a call belongs to, the hook event it is a heartbeat
 * for, and the issue the run works on: so measured usage joins the run and
 * its issue, its stop is told, and the session is kept among the active
 * runs. An issue key that isn't one is refused, never cut.
 */
function readPlace(query: URLSearchParams) {
  return {
    run: parseInput(runKeyText.optional(), query.get("run") ?? undefined),
    session: parseInput(
      sessionRef.optional(),
      query.get("session") ?? undefined,
    ),
    event: parseInput(
      z.enum(heartbeatEvents).optional(),
      query.get("event") ?? undefined,
    ),
    issue: parseInput(issueKey.optional(), query.get("issue") ?? undefined),
    /** `dispatch=1`: the call starts a subagent, which grouped limits count. */
    dispatch:
      parseInput(
        z.literal("1").optional(),
        query.get("dispatch") ?? undefined,
      ) === "1",
  };
}

/** What the answer says of the call's run: its stop, and its run limit. */
async function runAnswer(
  context: RuntimeContext,
  { run, session, event, issue, dispatch }: ReturnType<typeof readPlace>,
  pinned: {
    call: string | undefined;
    digest: string | null;
    workspaceRevision: string | null;
    refused: boolean;
  },
) {
  const { call, ...admission } = pinned;
  if (run && session) await noteSession(context, { run, session, issue });
  const stopped = run === undefined ? undefined : await runStop(context, run);
  // A stopped run, like a paused agent, is denied anyway: it takes no slot.
  const coordinated = await coordinateRun(
    context,
    run && session ? { run, session, event, call, issue, dispatch } : null,
    { ...admission, refused: admission.refused || !!stopped },
  );
  return {
    ...(stopped === undefined ? {} : { run_stopped: stopped }),
    ...coordinated,
  };
}
