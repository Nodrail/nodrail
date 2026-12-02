// What Cloud answers about a finished step's receipt, as the Cloud hook
// reads it: a refusal the agent can fix by handing back again, or a
// contract out of date, which only the person can fix.

/**
 * Cloud read the receipt with a contract other than the hook's, or the
 * hook had none for an agent Cloud has one for: no resend can fix that,
 * so the person is told, and the agent isn't.
 */
export function staleNote(answer: unknown, agent: string): string | null {
  const receipt = (answer as { receipt?: { stale?: unknown } } | null)?.receipt;
  return receipt?.stale === true
    ? `Nodrail: ${agent}'s receipt contract is out of date. Run nodrail apply.`
    : null;
}

/**
 * What Cloud said of a receipt it read: refused, with a reason it is safe
 * to show. Not when the contract is out of date: the agent can't fix that.
 */
export function refusedReceipt(answer: unknown): string | null {
  if (typeof answer !== "object" || answer === null) return null;
  const { receipt } = answer as { receipt?: unknown };
  if (typeof receipt !== "object" || receipt === null) return null;
  const { state, reason, stale } = receipt as {
    state?: unknown;
    reason?: unknown;
    stale?: unknown;
  };
  if (stale === true) return null;
  if (state !== "invalid" && state !== "missing") return null;
  return typeof reason === "string" && reason ? reason.slice(0, 500) : state;
}

/** A hook's result with a note for the person, when there is one. */
export const withNote = <T extends { stderr: string }>(
  result: T,
  note: string | null,
) => (note ? { ...result, stderr: `${result.stderr}${note}\n` } : result);
