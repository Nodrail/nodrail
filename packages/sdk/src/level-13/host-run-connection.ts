import type { ConnectionSpec } from "../connections.ts";

/**
 * Whether the host itself connects to a remote connection, in place of
 * Nodrail. Not read yet: every remote connection runs through Nodrail.
 */
export const usesHostRunConnection = (_spec: ConnectionSpec): boolean => false;
