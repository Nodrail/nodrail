import { NextResponse } from "next/server";
import { z } from "zod";
import {
  accessRun,
  accessSession,
  idempotencyKey,
  policyDigest,
  runtimeAgent,
} from "@/contracts/v1/runtime";
import { heartbeatEvents } from "@/contracts/v1/coordination";
import { AppError, parseInput } from "@/server/db/context";
import { admitRun, heartbeat } from "@/server/modules/coordination";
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
  // The run and session a call belongs to, so measured usage joins the run.
  const run = parseInput(accessRun.optional(), query.get("run") ?? undefined);
  const session = parseInput(
    accessSession.optional(),
    query.get("session") ?? undefined,
  );
  const event = parseInput(
    z.enum(heartbeatEvents).optional(),
    query.get("event") ?? undefined,
  );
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
  if (run && session) await noteSession(context, { run, session });
  const stopped = run === undefined ? undefined : await runStop(context, run);
  const beat = run && session ? { run, session, event, call } : null;
  if (beat) await heartbeat(context, beat);
  // A paused agent is refused anyway, so it takes no run slot.
  const runLimit =
    beat && !caller.refusal
      ? await admitRun(context, beat, {
          digest,
          workspaceRevision: query.get("workspace_revision"),
        })
      : null;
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
      ...(stopped === undefined ? {} : { run_stopped: stopped }),
      ...(beat ? { run_limit: runLimit } : {}),
    },
    {
      headers: { "cache-control": "private, no-store", vary: "Authorization" },
    },
  );
});
