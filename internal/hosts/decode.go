package hosts

import (
	"crypto/sha256"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"time"

	"nodrail.local/observe/internal/config"
	"nodrail.local/observe/internal/input"
	"nodrail.local/observe/internal/model"
)

const maxNativeInput = 1 << 20
const maxReceipt = 8 << 10

// Decode adapts one native command-hook payload. Unsupported or malformed
// events are deliberately neutral and return false.
func Decode(adapter, root string, raw []byte, cfg *config.Config, now time.Time) (model.Observation, bool) {
	if cfg == nil || len(raw) == 0 || len(raw) > maxNativeInput || (adapter != "claude-code" && adapter != "codex") {
		return model.Observation{}, false
	}
	in, err := input.Object(raw)
	if err != nil {
		return model.Observation{}, false
	}
	if !containedCWD(root, str(in, "cwd")) {
		return model.Observation{}, false
	}
	event := str(in, "hook_event_name")
	session := nativeID(in, "session_id")
	if event == "" || session == "" {
		return model.Observation{}, false
	}
	hostCfg, configured := cfg.Hosts[adapter]
	if !configured {
		return model.Observation{}, false
	}
	o := model.Observation{Adapter: adapter, Run: session, Provenance: "host", At: now, Observed: now}
	if cfg.Projection.Names {
		o.Model = nativeName(in, "model")
	}
	if adapter == "codex" {
		o.Turn = nativeID(in, "turn_id")
	}
	switch event {
	case "UserPromptExpansion":
		// Typed Claude commands bypass the Skill tool. The expansion
		// identifies an invocation only. Never read the prompt or args.
		if adapter != "claude-code" || str(in, "expansion_type") != "slash_command" {
			return model.Observation{}, false
		}
		o.Stage = cfg.MatchStage("skill", str(in, "command_name"))
		if o.Stage == "" {
			return model.Observation{}, false
		}
		o.Op = "skill.invoked"
	case "SessionStart":
		o.Op = "session.start"
	case "SubagentStart":
		o.Op, o.Attempt = "attempt.start", nativeID(in, "agent_id")
		o.Stage = cfg.MatchStage("agent", str(in, "agent_type"))
		if cfg.Projection.Names {
			o.Actor = nativeName(in, "agent_type")
		}
		if o.Attempt == "" {
			return model.Observation{}, false
		}
	case "PreToolUse":
		o.Op, o.Tool = "tool.start", nativeID(in, "tool_use_id")
		toolName := str(in, "tool_name")
		o.Stage = cfg.MatchStage("tool", toolName)
		if cfg.Projection.Names {
			o.ToolName = nativeName(in, "tool_name")
		}
		if adapter == "claude-code" && toolName == "Skill" {
			skillInput, _ := in["tool_input"].(map[string]any)
			if skill, ok := skillInput["skill"].(string); ok {
				if label := cfg.MatchStage("skill", skill); label != "" {
					o.Stage = label
				}
			}
		}
		if adapter == "claude-code" {
			o.Attempt = nativeID(in, "agent_id")
		} // Codex caller is intentionally unknown.
		if o.Tool == "" {
			return model.Observation{}, false
		}
	case "PostToolUse":
		o.Op, o.Tool = "tool.end", nativeID(in, "tool_use_id")
		if cfg.Projection.Names {
			o.ToolName = nativeName(in, "tool_name")
		}
		if adapter == "claude-code" {
			o.Attempt = nativeID(in, "agent_id")
			// PreToolUse may still be denied. Only a successful handback
			// carries a claim, and only for an explicitly bound caller.
			if str(in, "tool_name") == "SubagentHandback" && o.Attempt != "" {
				actor := nativeName(in, "agent_type")
				if source := hostCfg.Receipts[actor]; source != "" {
					args, _ := in["tool_input"].(map[string]any)
					digest := sha256.Sum256([]byte(actor))
					o.DeliveryActor = string(digest[:])
					decodeReceipt(&o, cfg, source, str(args, "message"))
				}
			}
		}
		if o.Tool == "" {
			return model.Observation{}, false
		}
	case "PostModelRequest":
		if adapter != "codex" || hostCfg.Usage == nil || hostCfg.Usage.Source == "" || len(hostCfg.Usage.Fields) == 0 {
			return model.Observation{}, false
		}
		usage, ok := in["token_usage"].(map[string]any)
		if !ok {
			o.Diagnostic = "usage_unavailable"
			return o, true
		}
		data := make(map[string]any, len(hostCfg.Usage.Fields))
		for field, path := range hostCfg.Usage.Fields {
			value, _ := usagePath(usage, path)
			if n, ok := value.(json.Number); ok {
				data[field] = n
			}
		}
		projected, err := cfg.ProjectData(hostCfg.Usage.Source, data)
		if err != nil || len(projected) == 0 {
			o.Diagnostic = "usage_unavailable"
			return o, true
		}
		source := cfg.Sources[hostCfg.Usage.Source]
		o.Op, o.Source, o.Class, o.Provenance, o.Data = "usage", hostCfg.Usage.Source, source.Class, "host", projected
		o.Actor = ""
	case "PostToolUseFailure":
		if adapter != "claude-code" {
			return model.Observation{}, false
		}
		o.Op, o.Tool, o.Failure = "tool.end", nativeID(in, "tool_use_id"), true
		if cfg.Projection.Names {
			o.ToolName = nativeName(in, "tool_name")
		}
		if cfg.Projection.Failures {
			describeFailure(&o, in)
		}
		o.Attempt = nativeID(in, "agent_id")
		if o.Tool == "" {
			return model.Observation{}, false
		}
	case "SubagentStop":
		o.Op, o.Attempt = "attempt.end", nativeID(in, "agent_id")
		o.UntypedStop = adapter == "claude-code" && (in["agent_type"] == nil || in["agent_type"] == "")
		agentType := nativeName(in, "agent_type")
		if cfg.Projection.Names {
			o.Actor = agentType
		}
		if o.Attempt == "" {
			return model.Observation{}, false
		}
		if source, ok := hostCfg.Receipts[agentType]; ok && source != "" {
			decodeReceipt(&o, cfg, source, str(in, "last_assistant_message"))
		}
		if cfg.Projection.Usage && adapter == "claude-code" {
			o.Usage = readUsage(str(in, "agent_transcript_path"), o.Attempt)
		}
	case "Stop":
		o.Op = "turn.end"
	case "SessionEnd":
		o.Op = "session.end"
		if cfg.Projection.Usage && adapter == "claude-code" {
			o.Usage = readUsage(str(in, "transcript_path"), "")
		}
	default:
		return model.Observation{}, false
	}
	if o.Op == "" {
		return model.Observation{}, false
	}
	// Dedupe IDs are scoped structural tuples and include operation phase. Weak
	// lifecycle events intentionally have no native ID and are not deduplicated.
	switch o.Op {
	case "tool.start", "tool.end":
		o.ID = tupleID(adapter, session, o.Turn, o.Op, o.Tool)
	case "attempt.start", "attempt.end":
		if adapter == "claude-code" && hostCfg.Continuations == "ordered" {
			if prompt := nativeID(in, "prompt_id"); prompt != "" {
				sum := sha256.Sum256([]byte(prompt))
				o.PromptDigest = string(sum[:])
			}
			if o.Op == "attempt.end" {
				// Compare repeated completions without retaining their text.
				sum := sha256.Sum256([]byte(str(in, "last_assistant_message")))
				o.StopDigest = string(sum[:])
			}
		}
		if o.Turn != "" {
			o.ID = tupleID(adapter, session, o.Turn, o.Op, o.Attempt)
		}
	}
	// An end must agree with the corresponding start even when names
	// are excluded from projection. Do not send raw names to peers.
	var match string
	switch o.Op {
	case "attempt.start", "attempt.end":
		match = nativeName(in, "agent_type")
	case "tool.start", "tool.end":
		match = nativeName(in, "tool_name")
	}
	if match != "" {
		sum := sha256.Sum256([]byte(match))
		o.MatchDigest = string(sum[:])
	}
	o.Fingerprint = fingerprint(o)
	return o, true
}

func str(m map[string]any, k string) string { v, _ := m[k].(string); return v }

func nativeID(m map[string]any, key string) string {
	s := str(m, key)
	if len(s) == 0 || len(s) > 128 {
		return ""
	}
	for _, r := range s {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune("._:-", r)) {
			return ""
		}
	}
	return s
}

func nativeName(m map[string]any, key string) string {
	s := nativeID(m, key)
	if s == "" || s == "." || s == ".." {
		return ""
	}
	return s
}

func tupleID(values ...string) string { b, _ := json.Marshal(values); return string(b) }

func containedCWD(root, cwd string) bool {
	if !filepath.IsAbs(root) || !filepath.IsAbs(cwd) {
		return false
	}
	rootReal, err := filepath.EvalSymlinks(root)
	if err != nil {
		return false
	}
	cwdReal, err := filepath.EvalSymlinks(cwd)
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(rootReal, cwdReal)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return false
	}
	info, err := os.Stat(cwdReal)
	return err == nil && info.IsDir()
}

func usagePath(root map[string]any, path string) (any, bool) {
	if path == "" {
		return nil, false
	}
	var current any = root
	for _, part := range strings.Split(path, ".") {
		if part == "" {
			return nil, false
		}
		object, ok := current.(map[string]any)
		if !ok {
			return nil, false
		}
		current, ok = object[part]
		if !ok {
			return nil, false
		}
	}
	return current, true
}

func decodeReceipt(o *model.Observation, cfg *config.Config, source, message string) {
	data, state := receipt(message)
	o.ReceiptState = state
	if state != "valid" {
		return
	}
	projected, err := cfg.ProjectData(source, data)
	if err != nil {
		o.ReceiptState = "invalid"
		return
	}
	o.Extra = &model.Observation{Adapter: o.Adapter, Run: o.Run, At: o.At, Observed: o.Observed,
		Source: source, Class: cfg.Sources[source].Class, Provenance: "agent", Data: projected}
}

func fingerprint(o model.Observation) []byte {
	type projectedReceipt struct {
		Source, Class, Provenance string
		Data                      map[string]any
	}
	var extra any
	if o.Extra != nil {
		extra = projectedReceipt{o.Extra.Source, o.Extra.Class, o.Extra.Provenance, o.Extra.Data}
	}
	b, _ := json.Marshal(struct {
		Adapter, Run, Attempt, Tool, Turn, Op, Actor, ToolName, Model, ReceiptState string
		Failure                                                                     bool
		Extra                                                                       any
		Stage                                                                       string `json:",omitempty"`
		DeliveryActor                                                               []byte `json:",omitempty"`
	}{o.Adapter, o.Run, o.Attempt, o.Tool, o.Turn, o.Op, o.Actor, o.ToolName, o.Model, o.ReceiptState, o.Failure, extra, o.Stage, []byte(o.DeliveryActor)})
	return b
}

// receipt accepts exactly one fenced block and rejects duplicate JSON keys.
func receipt(message string) (map[string]any, string) {
	const open = "```nodrail-receipt\n"
	markers := strings.Count(message, "```nodrail-receipt")
	if markers == 0 {
		return nil, "absent"
	}
	if len(message) > 256<<10 || markers != 1 {
		return nil, "invalid"
	}
	i := strings.Index(message, open)
	if i < 0 {
		return nil, "invalid"
	}
	if i > 0 && message[i-1] != '\n' {
		return nil, "invalid"
	}
	start := i + len(open)
	endRel := strings.Index(message[start:], "\n```")
	if endRel < 0 {
		return nil, "invalid"
	}
	end := start + endRel
	if strings.TrimSpace(message[end+4:]) != "" {
		return nil, "invalid"
	}
	body := message[start:end]
	if len(body) > maxReceipt {
		return nil, "invalid"
	}
	obj, err := input.Object([]byte(body))
	if err != nil {
		return nil, "invalid"
	}
	return obj, "valid"
}
