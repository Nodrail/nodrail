import type { PolicyDocument } from "../policies.ts";

/**
 * Whether a run limit the control plane counts holds a call for a slot
 * (`wait`). Not read yet: the compiler refuses it.
 */
export const usesSharedWait = (_document: PolicyDocument): boolean => false;
