import { createHash } from "node:crypto";

/**
 * A session as Nodrail names it off the machine: the first 32 hex characters
 * of the session id's SHA-256, the same hash that names its pin file. The
 * raw id never leaves the machine in a run's report or the access check.
 */
export const sessionRef = (sessionId: string) =>
  createHash("sha256").update(sessionId).digest("hex").slice(0, 32);

export const SESSION_REF = /^[0-9a-f]{32}$/;
