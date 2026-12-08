import { forServer } from "@nodrail/sdk/command-line";
import type { LiveRules, ProjectApply } from "../api.ts";
import type { Check } from "./plan.ts";

type Submission = Pick<ProjectApply, "yaml" | "declarations" | "intended">;

/**
 * The intended revision in the form this server reads: without webhook
 * notifications for one that doesn't send them (it lists
 * `notifications.webhook` in the live rules' `features`), and the plan's
 * check that says which go, or that none can.
 */
export function servedSubmission(
  submission: Submission,
  live: LiveRules,
): { submission: Submission; notifications: Check[] } {
  const declared = submission.intended.notifications ?? [];
  const intended = forServer(
    submission.intended,
    new Set(live.features ?? []),
  ) as Submission["intended"];
  const served = { submission: { ...submission, intended } };
  if (!declared.length) return { ...served, notifications: [] };
  const named = declared
    .map((note) => `${note.name} (${note.event} → ${note.webhook})`)
    .join(", ");
  const sent = !!intended.notifications;
  return {
    ...served,
    notifications: [
      {
        name: "webhook notifications",
        // Not a failure: the rest publishes, and plan says what doesn't.
        ok: true,
        detail: sent
          ? `The control plane sends ${named}.`
          : `This control plane doesn't send webhook notifications; upgrade it to send ${named}.`,
      },
    ],
  };
}
