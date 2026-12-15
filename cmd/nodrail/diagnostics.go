package main

// Keep hints local to the CLI. Never interpolate payloads, identifiers, or
// environment values into a rejection, including in an automated JSONL stream.
func hint(code string) string {
	switch code {
	case "ambiguous_root":
		return "This run already has a root. Set parent for a child or choose a fresh run ID for a resumed invocation."
	case "duplicate_context":
		return "This run already used that traceparent. Replay the original event unchanged or start a new invocation with a fresh run ID."
	case "attempt_exists":
		return "This attempt ID is already in use. Give repeated work a new attempt ID. For redelivery, replay the original record unchanged."
	case "duplicate_id_conflict":
		return "The event ID already identifies different input in this run. Replay the original line including at, or use a new ID for a distinct event."
	case "invalid_timestamp":
		return "Set at to a UTC timestamp ending in Z, for example 2026-01-01T00:00:00Z. Convert numeric offsets to UTC first."
	case "invalid_identity":
		return "Supply run and attempt IDs, plus id for JSONL. Use 1-128 ASCII letters, digits, dots, underscores, colons or hyphens."
	case "invalid_actor":
		return "Supply actor on start. For stage start, set --actor or NODRAIL_ACTOR."
	case "invalid_parent", "self_parent":
		return "Use the parent attempt ID in the same run with a different child attempt ID. Choose either parent or traceparent."
	case "invalid_context":
		return "Copy traceparent from the upstream start acknowledgement. Omit parent when passing traceparent."
	case "parent_not_open":
		return "Use the original run and open parent attempt in the same state directory. For a remote start, pass traceparent instead."
	case "stage_not_open":
		return "Use context.run and context.attempt from an open stage start in this state directory. Send receipts before ending it."
	case "stage_mismatch":
		return "End the stage with the original stage name and its own start context."
	case "unknown_stage", "invalid_stage":
		return "Choose an exact stage name declared under stages in the active YAML."
	case "stage_not_allowed":
		return "Set stage only on start. Subsequent lines use the same run and attempt."
	case "invalid_receipt":
		return "Choose a source declared with class receipt. Send events and evidence through nodrail record."
	case "unknown_source":
		return "Use a name from sources in the active YAML. Inspect its fields with nodrail schema SOURCE."
	case "unknown_relation":
		return "Declare the relation in relationships and target an attempt in the same run."
	case "invalid_link_target":
		return "Target a different attempt ID in this run. Use traceparent to continue across runs."
	case "expected_object", "invalid_data":
		return "Supply one JSON object. For record, put the source fields inside data."
	case "duplicate_json_key":
		return "Supply each JSON key once, including inside nested objects."
	case "missing_config":
		return "Pass --config FILE or set NODRAIL_CONFIG to your recipe path."
	case "endpoint":
		return "Set the variable named by exporter.endpoint_env to an HTTPS base URL or use HTTP on a literal loopback IP for local tests."
	case "generation_changed":
		return "Restart the reader with the intended configuration. Check pending delivery before changing recipes or destinations."
	case "queue_full":
		return "Check nodrail status and collector availability. Drain pending work with nodrail flush before retrying."
	case "delivery_incomplete":
		return "Check nodrail status for an active sender, pending requests or drops. Wait for any active sender before flushing again."
	}
	return ""
}
