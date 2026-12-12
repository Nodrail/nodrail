import type { PolicyDocument } from "../policies.ts";

/**
 * Whether a gate asks for `externally-verified` evidence about a key, or by
 * age or count. Not read yet: the compiler refuses it.
 */
export const usesVerifiedHistory = (_document: PolicyDocument): boolean =>
  false;
