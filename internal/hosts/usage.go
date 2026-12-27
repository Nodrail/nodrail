package hosts

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"golang.org/x/sys/unix"

	"nodrail.local/observe/internal/model"
)

// Claude Code hooks carry no token counts, so projection.usage reads them from
// the session's transcript file. Its format is undocumented and can change.
// Everything that depends on it is in this file. Only counts, times and listed
// names leave it.
const (
	maxTranscript    = 16 << 20
	maxUsageRequests = 4096
	maxTokens        = 1e12
	usageTimeout     = 100 * time.Millisecond
)

// Claude model names as used by the API and the cloud platforms. Anything else
// could be an account-specific name, so it becomes _OTHER.
var modelRE = regexp.MustCompile(`^((us|eu|jp|au|apac|us-gov|global)\.)?(anthropic\.)?claude-[a-z0-9.-]{1,48}(@[0-9]{8})?(:[0-9]{1,2})?(\[1m\])?$`)

type transcriptRecord struct {
	Type, Subtype, RequestID, AgentID string
	IsSidechain                       bool
	Timestamp                         time.Time
	Message                           struct {
		ID, Model  string
		StopReason *string `json:"stop_reason"`
		Content    json.RawMessage
		Usage      struct {
			Input      *int64 `json:"input_tokens"`
			Output     *int64 `json:"output_tokens"`
			CacheRead  *int64 `json:"cache_read_input_tokens"`
			CacheWrite *int64 `json:"cache_creation_input_tokens"`
			Iterations []struct{ Type string }
		}
	}
}

// readUsage never fails. An empty result means the counts are unavailable.
func readUsage(path, agent string) *model.Usage {
	return within(usageTimeout, func() *model.Usage { return scanUsage(path, agent) })
}

// within abandons a stalled filesystem, because the hook must still be recorded.
func within(limit time.Duration, scan func() *model.Usage) *model.Usage {
	done := make(chan *model.Usage, 1)
	go func() { done <- scan() }()
	select {
	case usage := <-done:
		return usage
	case <-time.After(limit):
		return &model.Usage{}
	}
}

func scanUsage(path, agent string) *model.Usage {
	if rest, ok := strings.CutPrefix(path, "~/"); ok {
		if home, err := os.UserHomeDir(); err == nil {
			path = filepath.Join(home, rest)
		}
	}
	if !filepath.IsAbs(path) || filepath.Ext(path) != ".jsonl" {
		return &model.Usage{}
	}
	f, err := os.OpenFile(path, os.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
	if err != nil {
		return &model.Usage{}
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return &model.Usage{}
	}
	// Read the end of a large file. The latest work is what just finished.
	offset := max(0, info.Size()-maxTranscript)
	data := make([]byte, info.Size()-offset)
	if _, err := io.ReadFull(io.NewSectionReader(f, offset, int64(len(data))), data); err != nil {
		return &model.Usage{}
	}
	if offset > 0 {
		_, data, _ = bytes.Cut(data, []byte("\n"))
	}
	return parseUsage(data, agent, offset > 0)
}

func parseUsage(data []byte, agent string, truncated bool) *model.Usage {
	// A line without its newline is still being written.
	out := &model.Usage{Partial: len(data) > 0 && data[len(data)-1] != '\n'}
	index := map[string]int{}
	var last transcriptRecord
	for line := range bytes.Lines(data) {
		// Only lines with these words are decoded, to stay within the time
		// limit. The others only have to be intact.
		if !bytes.Contains(line, []byte(`"assistant"`)) && !bytes.Contains(line, []byte(`"compact_boundary"`)) {
			out.Partial = out.Partial || len(bytes.TrimSpace(line)) > 0 && !json.Valid(line)
			continue
		}
		var r transcriptRecord
		if err := json.Unmarshal(line, &r); err != nil {
			// Type is set when only another field had an unexpected shape.
			out.Partial = out.Partial || r.Type == "" || r.Type == "assistant" || r.Subtype == "compact_boundary"
			continue
		}
		// Subagents have their own files. Skip their records in a session's
		// file so that a request is counted once. The host writes <synthetic>
		// for messages that no model produced.
		compaction := r.Type == "system" && r.Subtype == "compact_boundary"
		if r.Type != "assistant" && !compaction || r.Message.Model == "<synthetic>" ||
			(agent == "" && (r.IsSidechain || r.AgentID != "")) || (agent != "" && r.AgentID != "" && r.AgentID != agent) {
			continue
		}
		// The host does not record the usage of the request that compacts.
		if compaction {
			if r.Timestamp.IsZero() {
				out.Partial = true
			} else {
				out.Requests = append(out.Requests, model.UsageRequest{At: r.Timestamp, Partial: true})
			}
			continue
		}
		u := r.Message.Usage
		request := model.UsageRequest{At: r.Timestamp, Model: modelLabel(r.Message.Model), Partial: r.Message.StopReason == nil}
		for _, field := range []struct {
			from *int64
			to   *int64
		}{{u.Input, &request.Input}, {u.Output, &request.Output}, {u.CacheRead, &request.CacheRead}, {u.CacheWrite, &request.CacheWrite}} {
			if field.from == nil || *field.from < 0 || *field.from > maxTokens {
				request.Partial = true
				continue
			}
			*field.to = *field.from
		}
		if u.Input == nil && u.Output == nil && u.CacheRead == nil && u.CacheWrite == nil {
			request.Model = ""
		}
		// The totals leave out iterations of any other type.
		for _, iteration := range u.Iterations {
			request.Partial = request.Partial || iteration.Type != "message"
		}
		if r.Timestamp.IsZero() || r.RequestID+r.Message.ID == "" {
			out.Partial = true
			continue
		}
		last = r
		// One request spans several records. The last has the final counts.
		key := r.RequestID + "\x00" + r.Message.ID
		if i, ok := index[key]; ok {
			out.Requests[i] = request
			continue
		}
		index[key] = len(out.Requests)
		out.Requests = append(out.Requests, request)
	}
	if n := len(out.Requests) - maxUsageRequests; n > 0 {
		out.Requests, truncated = out.Requests[n:], true
	}
	if truncated && len(out.Requests) > 0 {
		out.Since = out.Requests[0].At
	}
	// The host writes the file late. After a pause or a tool call another
	// response is due, so the file ends too early unless that tool ends the work.
	if stop := last.Message.StopReason; stop != nil && (*stop == "pause_turn" || *stop == "tool_use" && !endsWork(last.Message.Content)) {
		out.Partial = true
	}
	return out
}

func endsWork(content json.RawMessage) bool {
	var blocks []struct{ Type, Name string }
	if json.Unmarshal(content, &blocks) != nil {
		return false
	}
	for _, b := range blocks {
		if b.Type == "tool_use" && (b.Name == "SubagentHandback" || b.Name == "StructuredOutput") {
			return true
		}
	}
	return false
}

func modelLabel(name string) string {
	if modelRE.MatchString(name) {
		return name
	}
	return "_OTHER"
}
