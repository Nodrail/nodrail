package hosts

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
	"time"

	"nodrail.local/observe/internal/model"
)

var usageStart = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)

// usageLine builds one assistant record. Edits change its top-level or message fields.
func usageLine(second int, id string, input, output, read, write int64, stop string, edits ...func(record, message map[string]any)) string {
	message := map[string]any{"id": "msg_" + id, "model": "claude-sample-1", "stop_reason": stop,
		"content": []any{map[string]any{"type": "text", "text": "PLANTED"}},
		"usage": map[string]any{"input_tokens": input, "output_tokens": output, "cache_read_input_tokens": read,
			"cache_creation_input_tokens": write, "iterations": []any{map[string]any{"type": "message"}}}}
	record := map[string]any{"type": "assistant", "requestId": "req_" + id, "timestamp": usageStart.Add(time.Duration(second) * time.Second), "message": message}
	for _, edit := range edits {
		edit(record, message)
	}
	b, _ := json.Marshal(record)
	return string(b) + "\n"
}

func TestParseUsage(t *testing.T) {
	first := model.UsageRequest{At: usageStart.Add(time.Second), Model: "claude-sample-1", Input: 1, Output: 2, CacheRead: 3, CacheWrite: 4}
	open := first
	open.Partial = true
	good := usageLine(1, "a", 1, 2, 3, 4, "end_turn")
	tool := func(name string) func(r, m map[string]any) {
		return func(_, m map[string]any) { m["content"] = []any{map[string]any{"type": "tool_use", "name": name}} }
	}
	usage := func(key string, value any) func(r, m map[string]any) {
		return func(_, m map[string]any) { m["usage"].(map[string]any)[key] = value }
	}
	set := func(key string, value any) func(r, m map[string]any) {
		return func(r, _ map[string]any) { r[key] = value }
	}
	unknownRead := open
	unknownRead.CacheRead = 0
	zero, most := first, first
	zero.CacheRead, most.CacheRead = 0, maxTokens
	// No model marks missing usage: its time is known and its counts are not.
	gap := model.UsageRequest{At: usageStart.Add(2 * time.Second), Partial: true}
	noUsage := func(_, m map[string]any) { delete(m, "usage") }
	boundary := `{"type":"system","subtype":"compact_boundary","timestamp":"2026-01-01T00:00:02Z"}` + "\n"
	for _, tc := range []struct {
		name, data, agent string
		want              []model.UsageRequest
		partial           bool
	}{
		{"one", good, "", []model.UsageRequest{first}, false},
		{"empty", "", "", nil, false},
		{"last record of a request wins", usageLine(1, "a", 9, 9, 9, 9, "tool_use") + good, "", []model.UsageRequest{first}, false},
		{"other lines", "{\"type\":\"user\",\"message\":{\"content\":\"\\\"usage\\\"\"}}\n{\"type\":\"summary\",\"usage\":1}\n{\"message\":\"\\\"usage\\\"\",\"type\":\"system\",\"usage\":1}\n{\"type\":\"user\",\"message\":\"\",\"role\":\"assistant\"}\n\n" + good, "", []model.UsageRequest{first}, false},
		{"message id only", usageLine(1, "a", 1, 2, 3, 4, "end_turn", set("requestId", nil)), "", []model.UsageRequest{first}, false},
		{"two messages of one request", good + usageLine(1, "b", 1, 2, 3, 4, "end_turn", set("requestId", "req_a")), "", []model.UsageRequest{first, first}, false},
		{"one message id in two requests", good + usageLine(1, "a", 1, 2, 3, 4, "end_turn", set("requestId", "req_b")), "", []model.UsageRequest{first, first}, false},
		{"no id", good + usageLine(1, "", 1, 2, 3, 4, "end_turn", set("requestId", nil), func(_, m map[string]any) { m["id"] = "" }), "", []model.UsageRequest{first}, true},
		{"no time", good + usageLine(1, "b", 1, 2, 3, 4, "end_turn", set("timestamp", nil)), "", []model.UsageRequest{first}, true},
		{"synthetic", good + usageLine(2, "b", 0, 0, 0, 0, "stop_sequence", func(_, m map[string]any) { m["model"] = "<synthetic>" }), "", []model.UsageRequest{first}, false},
		{"unfinished response", usageLine(1, "a", 1, 2, 3, 4, "", func(_, m map[string]any) { m["stop_reason"] = nil }), "", []model.UsageRequest{open}, false},
		{"missing count", usageLine(1, "a", 1, 2, 3, 4, "end_turn", usage("cache_read_input_tokens", nil)), "", []model.UsageRequest{unknownRead}, false},
		{"negative count", usageLine(1, "a", 1, 2, 3, 4, "end_turn", usage("cache_read_input_tokens", -5)), "", []model.UsageRequest{unknownRead}, false},
		{"huge count", usageLine(1, "a", 1, 2, 3, 4, "end_turn", usage("cache_read_input_tokens", int64(1)<<60)), "", []model.UsageRequest{unknownRead}, false},
		{"other iteration", usageLine(1, "a", 1, 2, 3, 4, "end_turn", usage("iterations", []any{map[string]any{"type": "compaction"}})), "", []model.UsageRequest{open}, false},
		{"text count", good + usageLine(2, "b", 1, 2, 3, 4, "end_turn", usage("input_tokens", "7")), "", []model.UsageRequest{first}, true},
		{"no usage", good + usageLine(2, "b", 1, 2, 3, 4, "end_turn", noUsage), "", []model.UsageRequest{first, gap}, false},
		{"renamed counts", good + usageLine(2, "b", 1, 2, 3, 4, "end_turn", func(_, m map[string]any) { m["usage"] = map[string]any{"input": 1} }), "", []model.UsageRequest{first, gap}, false},
		{"no usage in a subagent's record", good + usageLine(2, "b", 1, 2, 3, 4, "end_turn", noUsage, set("agentId", "a1")), "", []model.UsageRequest{first}, false},
		{"unfinished record, then final", usageLine(1, "a", 1, 2, 3, 4, "", func(_, m map[string]any) { m["stop_reason"] = nil }) + good, "", []model.UsageRequest{first}, false},
		{"zero count", usageLine(1, "a", 1, 2, 0, 4, "end_turn"), "", []model.UsageRequest{zero}, false},
		{"largest count", usageLine(1, "a", 1, 2, maxTokens, 4, "end_turn"), "", []model.UsageRequest{most}, false},
		{"compaction", good + boundary, "", []model.UsageRequest{first, gap}, false},
		{"compaction of a subagent", good + strings.Replace(boundary, "{", `{"agentId":"a1",`, 1), "", []model.UsageRequest{first}, false},
		{"compaction without a time", good + strings.Replace(boundary, "timestamp", "time", 1), "", []model.UsageRequest{first}, true},
		{"compaction with a bad time", good + strings.Replace(boundary, "2026", "x", 1), "", []model.UsageRequest{first}, true},
		{"response due after a pause", usageLine(1, "a", 1, 2, 3, 4, "pause_turn"), "", []model.UsageRequest{first}, true},
		{"response after a pause", usageLine(1, "b", 1, 2, 3, 4, "pause_turn") + good, "", []model.UsageRequest{first, first}, false},
		{"line cut before usage", `{"type":"assistant","message":{"id":"m` + "\n" + good, "", []model.UsageRequest{first}, true},
		{"line cut before its type", `{"parentUuid":"` + "\n" + good, "", []model.UsageRequest{first}, true},
		{"line cut and joined to the next", `{"parentUuid":"` + good, "", nil, true},
		{"cut line", good + `{"type":"assistant","message":{"usa`, "", []model.UsageRequest{first}, true},
		{"damaged line", good + "{\"usage\":\n", "", []model.UsageRequest{first}, true},
		{"subagent in a session file", good + usageLine(2, "b", 5, 5, 5, 5, "end_turn", set("isSidechain", true)) + usageLine(3, "c", 5, 5, 5, 5, "end_turn", set("agentId", "a1")), "", []model.UsageRequest{first}, false},
		{"own agent", usageLine(1, "a", 1, 2, 3, 4, "end_turn", set("isSidechain", true), set("agentId", "a1")), "a1", []model.UsageRequest{first}, false},
		{"other agent", good + usageLine(2, "b", 5, 5, 5, 5, "end_turn", set("agentId", "a2")), "a1", []model.UsageRequest{first}, false},
		{"response due after a tool", usageLine(1, "a", 1, 2, 3, 4, "tool_use", tool("Bash")), "", []model.UsageRequest{first}, true},
		{"unreadable content", usageLine(1, "a", 1, 2, 3, 4, "tool_use", func(_, m map[string]any) { m["content"] = "text" }), "", []model.UsageRequest{first}, true},
		{"handback ends the work", usageLine(1, "a", 1, 2, 3, 4, "tool_use", tool("SubagentHandback")), "", []model.UsageRequest{first}, false},
		{"structured output ends the work", usageLine(1, "a", 1, 2, 3, 4, "tool_use", tool("StructuredOutput")), "", []model.UsageRequest{first}, false},
	} {
		got := parseUsage([]byte(tc.data), tc.agent, false)
		if !reflect.DeepEqual(got.Requests, tc.want) || got.Partial != tc.partial || !got.Since.IsZero() {
			t.Errorf("%s: %+v", tc.name, got)
		}
	}
	if got := parseUsage([]byte(good), "", true); !got.Since.Equal(first.At) {
		t.Errorf("truncated: %+v", got)
	}
	var many strings.Builder
	for i := range maxUsageRequests + 2 {
		many.WriteString(usageLine(i, fmt.Sprint(i), 1, 1, 1, 1, "end_turn"))
	}
	if got := parseUsage([]byte(many.String()), "", false); len(got.Requests) != maxUsageRequests || !got.Since.Equal(usageStart.Add(2*time.Second)) {
		t.Errorf("request cap: %d since %v", len(got.Requests), got.Since)
	}
}

func TestModelLabel(t *testing.T) {
	for _, name := range []string{"claude-sample-1-20260101", "claude-sample-1[1m]", "us.anthropic.claude-sample-1-v1:0", "claude-sample@20260101"} {
		if modelLabel(name) != name {
			t.Errorf("dropped %q", name)
		}
	}
	for _, name := range []string{"", "arn:aws:bedrock:us-east-1:123456789012:inference-profile/claude-sample", "my-deployment", "acme.claude-sample-1", "claude-Secret", "claude-" + strings.Repeat("a", 60), "claude-a\nb", "sk-claude-abc", "claude-a b"} {
		if got := modelLabel(name); got != "_OTHER" {
			t.Errorf("%q became %q", name, got)
		}
	}
}

func TestScanUsageFiles(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	write := func(name, text string) string {
		file := filepath.Join(home, name)
		if err := os.WriteFile(file, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
		return file
	}
	good := usageLine(1, "a", 1, 2, 3, 4, "end_turn")
	file := write("good.jsonl", good)
	for _, name := range []string{file, "~/good.jsonl"} {
		if got := readUsage(name, ""); len(got.Requests) != 1 {
			t.Errorf("%s: %+v", name, got)
		}
	}
	link := filepath.Join(home, "link.jsonl")
	fifo := filepath.Join(home, "fifo.jsonl")
	folder := filepath.Join(home, "folder.jsonl")
	if err := os.Symlink(file, link); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(fifo, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(folder, 0700); err != nil {
		t.Fatal(err)
	}
	t.Chdir(home)
	for _, name := range []string{"", "good.jsonl", link, fifo, folder, filepath.Join(home, "missing.jsonl"), write("good.txt", good), "/dev/zero", "/x\x00.jsonl"} {
		start := time.Now()
		got := within(10*time.Second, func() *model.Usage { return scanUsage(name, "") })
		if len(got.Requests) != 0 || time.Since(start) > 5*time.Second {
			t.Errorf("%q was read or blocked: %+v", name, got)
		}
	}
	// Only the end of a large file is read, and the cut line is not damage.
	old := usageLine(1, "a", 1, 2, 3, 4, "end_turn", func(_, m map[string]any) { m["content"] = strings.Repeat("x", maxTranscript) })
	huge := write("huge.jsonl", old+usageLine(9, "z", 5, 5, 5, 5, "end_turn"))
	got := scanUsage(huge, "")
	if len(got.Requests) != 1 || got.Requests[0].Input != 5 || got.Partial || !got.Since.Equal(usageStart.Add(9*time.Second)) {
		t.Errorf("huge: %+v", got)
	}
}

func TestUsageIsReadOnlyForClaudeCodeWhenOn(t *testing.T) {
	cfg := fixtureConfig(t)
	root := t.TempDir()
	file := filepath.Join(t.TempDir(), "t.jsonl")
	if err := os.WriteFile(file, []byte(usageLine(1, "a", 1, 2, 3, 4, "end_turn")), 0600); err != nil {
		t.Fatal(err)
	}
	for _, on := range []bool{false, true} {
		cfg.Projection.Usage = on
		for _, host := range []string{"claude-code", "codex"} {
			for _, event := range []string{"SessionStart", "SubagentStart", "SubagentStop", "Stop", "SessionEnd"} {
				raw, _ := json.Marshal(map[string]any{"hook_event_name": event, "session_id": "s1", "cwd": root, "agent_id": "a1", "agent_type": "Explore", "transcript_path": file, "agent_transcript_path": file})
				o, _ := Decode(host, root, raw, cfg, usageStart)
				want := on && host == "claude-code" && (event == "SubagentStop" || event == "SessionEnd")
				if (o.Usage != nil) != want || want && len(o.Usage.Requests) != 1 {
					t.Errorf("%s %s on=%v: %+v", host, event, on, o.Usage)
				}
				// Event identity must not depend on the option or this version.
				if b, _ := json.Marshal(o); strings.Contains(string(b), "Usage") {
					t.Errorf("usage is part of the event identity: %s", b)
				}
			}
		}
	}
}

func TestUsageReadIsAbandoned(t *testing.T) {
	stalled := make(chan struct{})
	defer close(stalled)
	done := make(chan *model.Usage, 1)
	go func() {
		done <- within(time.Millisecond, func() *model.Usage { <-stalled; return &model.Usage{Partial: true} })
	}()
	select {
	case got := <-done:
		if got == nil || got.Partial || len(got.Requests) != 0 {
			t.Fatalf("stalled read returned %+v", got)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("stalled read held the hook")
	}
}

func FuzzUsage(f *testing.F) {
	good := usageLine(1, "a", 1, 2, 3, 4, "end_turn")
	f.Add([]byte(good+good), "")
	f.Add([]byte(good+usageLine(2, "b", 1, 2, 3, 4, "tool_use")), "a1")
	f.Add([]byte("{\"usage\":\xff\x00"), "")
	f.Add([]byte(good+`{"type":"system","subtype":"compact_boundary","timestamp":"2026-01-01T00:00:02Z"}`+"\n"), "")
	f.Add([]byte(strings.Replace(good, "claude-sample-1", "PLANTED", 1)), "")
	counted := func(u *model.Usage) (n int) {
		for _, r := range u.Requests {
			if r.Model != "" {
				n++
			}
		}
		return n
	}
	f.Fuzz(func(t *testing.T, data []byte, agent string) {
		got := parseUsage(data, agent, false)
		if len(got.Requests) > bytes.Count(data, []byte("\n"))+1 {
			t.Fatal("more requests than records")
		}
		for _, r := range got.Requests {
			for _, n := range []int64{r.Input, r.Output, r.CacheRead, r.CacheWrite} {
				if n < 0 || n > maxTokens {
					t.Fatalf("count out of range: %d", n)
				}
			}
			if r.At.IsZero() || r.Model != "" && r.Model != "_OTHER" && !modelRE.MatchString(r.Model) {
				t.Fatalf("unexpected request: %+v", r)
			}
		}
		if again := parseUsage(append(bytes.Clone(data), data...), agent, false); len(data) > 0 && data[len(data)-1] == '\n' && counted(again) != counted(got) {
			t.Fatal("a repeated record was counted twice")
		}
	})
}
