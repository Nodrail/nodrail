/**
 * Limits on the agents' own usage telemetry (OTLP metrics and logs). The
 * body limit is the traces one, MAX_OTLP_BODY_BYTES in inventory.ts.
 */

/** Kept data points and log records in one export; more is refused whole. */
export const MAX_USAGE_POINTS_PER_EXPORT = 5000;

/** A model's name as a host reports it: `claude-opus-4-5`, `gpt-5.1-codex`. */
export const MODEL_PATTERN = /^[A-Za-z0-9._:/@[\]-]{1,100}$/;
export const MAX_MODEL_LENGTH = 100;

/** A subagent type, lowercased: `explore`, `general-purpose`, `custom`. */
export const AGENT_NAME_PATTERN = /^[a-z0-9][a-z0-9_:-]{0,62}$/;

/** The host's own session id, before it is hashed. */
export const MAX_SESSION_ID_LENGTH = 200;
