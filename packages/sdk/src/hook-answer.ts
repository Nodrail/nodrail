// What a hook tells Claude Code of a call: nothing (the host's own
// permissions decide), deny with why, or, in a job's session only, allow.
export type HookResult = { stdout: string; stderr: string; exitCode: number };

export const allowQuietly: HookResult = { stdout: "", stderr: "", exitCode: 0 };

/** Claude Code's own answer to a PreToolUse hook. */
const answer = (
  permissionDecision: "allow" | "deny",
  reason: string,
): HookResult => ({
  stdout: JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision,
      permissionDecisionReason: reason,
    },
  }),
  stderr: "",
  exitCode: 0,
});

/** Claude Code's own deny answer to a PreToolUse hook. */
export const deny = (reason: string) => answer("deny", reason);

/**
 * Claude Code's own allow answer: given only in a job's session, whose
 * host prompts nobody (see `jobAllows`).
 */
export const allow = (reason: string) => answer("allow", reason);
