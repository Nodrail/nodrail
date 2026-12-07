// Whether the host enforces the locked policy here: what `plan
// --require-active` and `job run` refuse to go on without.
import type { Command } from "../context.ts";
import { activation, policyRevisionPending } from "./activation.ts";
import { isReady, planSetup, type SetupPlan } from "./plan.ts";
import { checkSetup } from "./preflight.ts";
import { enforced, type Activation } from "./status.ts";

export const modeOf = (plan: SetupPlan) => plan.connect?.enforce ?? "on";
export const WATCH_DETAIL =
  "watch mode lets tool calls continue; set enforce: on, lock and apply again";

/**
 * Why the locked policy isn't what the host enforces here, as `plan
 * --require-active` refuses it, or null when it is: watch mode, a pending
 * revision, or a hook the host doesn't run.
 */
export function notEnforced(
  result: SetupPlan,
  active: Activation,
  revisionPending: boolean,
) {
  if (modeOf(result) === "watch")
    return `The policy isn't enforced here yet: ${WATCH_DETAIL}.`;
  if (enforced(active) && revisionPending)
    return "The locked policy revision is pending. Run nodrail apply.";
  if (!enforced(active))
    return `The policy isn't enforced here yet (${active.state}): ${active.detail}.`;
  return null;
}

/**
 * Why `host` doesn't enforce the locked policy in `root`, by the same
 * reading `plan --require-active` makes, or null when it does.
 */
export async function hostNotEnforced(
  command: Command,
  root: string,
  runtime: string,
) {
  const { io } = command;
  const result = planSetup({ root, home: io.home, env: io.env, runtime });
  const live = await checkSetup(command, root, result);
  if (!isReady(result))
    return "The setup here isn't what apply would make: run nodrail plan and see what is marked !.";
  const active = await activation(result, root, io);
  return notEnforced(
    result,
    active,
    policyRevisionPending(result) || live.changes?.publishes_policy === true,
  );
}
