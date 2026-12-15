package hosts

import (
	"bufio"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"nodrail.local/observe/internal/config"
)

func fixtureConfig(t *testing.T) *config.Config {
	t.Helper()
	path := filepath.Join("..", "..", "testdata", "nodrail.yaml")
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	c, err := config.Parse(b)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestDecodeNativeFixtures(t *testing.T) {
	cfg := fixtureConfig(t)
	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	root := t.TempDir()
	for _, host := range []string{"claude-code", "codex"} {
		t.Run(host, func(t *testing.T) {
			f, err := os.Open(filepath.Join("..", "..", "testdata", host+".jsonl"))
			if err != nil {
				t.Fatal(err)
			}
			defer f.Close()
			lines := bufio.NewScanner(f)
			count, receipts := 0, 0
			for lines.Scan() {
				var obj map[string]any
				if err := json.Unmarshal(lines.Bytes(), &obj); err != nil {
					t.Fatal(err)
				}
				obj["cwd"] = root
				raw, err := json.Marshal(obj)
				if err != nil {
					t.Fatal(err)
				}
				o, ok := Decode(host, root, raw, cfg, now.Add(time.Duration(count)*100*time.Millisecond))
				if !ok {
					t.Fatalf("fixture event %d not accepted: %s", count, raw)
				}
				count++
				if o.Op == "attempt.end" && o.ReceiptState == "valid" {
					receipts++
					if o.Extra == nil || o.Extra.Source != "report" || o.Extra.Data["decision"] != "ready" {
						t.Fatalf("unexpected projected receipt: %#v", o.Extra)
					}
				}
			}
			if err := lines.Err(); err != nil {
				t.Fatal(err)
			}
			if count != 7 || receipts != 1 {
				t.Fatalf("events=%d receipts=%d", count, receipts)
			}
		})
	}
}

func TestReceiptRejectsDuplicateAndTrailingContent(t *testing.T) {
	if _, state := receipt("A final message without a receipt"); state != "absent" {
		t.Fatalf("unstructured reply handled as %s", state)
	}
	for _, message := range []string{
		"```nodrail-receipt\n{\"decision\":\"ready\",\"decision\":\"redo\",\"issues\":1}\n```",
		"```nodrail-receipt\n{\"decision\":\"ready\",\"issues\":1}\n```\nextra",
		"```nodrail-receipt\n[]\n```",
	} {
		if _, state := receipt(message); state != "invalid" {
			t.Fatalf("accepted invalid receipt: %q", message)
		}
	}
}

func TestUnsafeNativeNamesAndOptionalUsage(t *testing.T) {
	cfg := fixtureConfig(t)
	cfg.Shapes["effort"].Fields["output"] = config.Field{Type: "integer", Optional: true, Share: "export"}
	host := cfg.Hosts["codex"]
	host.Usage = &config.Usage{Source: "effort_reading", Fields: map[string]string{"units": "input_tokens", "output": "output_tokens"}}
	cfg.Hosts["codex"] = host
	root := t.TempDir()
	data, _ := json.Marshal(map[string]any{"hook_event_name": "PostModelRequest", "session_id": "fixture", "cwd": root,
		"model": "/CANARY_PRIVATE_PATH", "token_usage": map[string]int{"input_tokens": 0}})
	o, ok := Decode("codex", root, data, cfg, time.Now())
	if !ok || o.Op != "usage" || o.Model != "" || o.Data["units"] != int64(0) || len(o.Data) != 1 {
		t.Fatalf("unsafe or missing usage projection: %#v", o)
	}
	data, _ = json.Marshal(map[string]string{"hook_event_name": "SubagentStart", "session_id": "fixture", "cwd": root, "agent_id": "one", "agent_type": "maker"})
	o, ok = Decode("codex", root, data, cfg, time.Now())
	if !ok || o.Op != "attempt.start" || o.ID != "" {
		t.Fatalf("child without a turn did not remain weakly identified: %#v", o)
	}
}

func TestConfiguredCodexUsageMapsNumericTokenLeavesOnly(t *testing.T) {
	cfg := fixtureConfig(t)
	cfg.Hosts["codex"] = config.Host{Usage: &config.Usage{Source: "effort_reading", Fields: map[string]string{"units": "input_tokens"}}}
	root := t.TempDir()
	input := []byte(`{"hook_event_name":"PostModelRequest","session_id":"s1","turn_id":"t1","cwd":"` + root + `","model":"m","token_usage":{"input_tokens":0,"secret":"CANARY"}}`)
	o, ok := Decode("codex", root, input, cfg, time.Now())
	if !ok || o.Op != "usage" || o.Source != "effort_reading" || o.Data["units"] != int64(0) {
		t.Fatalf("usage not projected: ok=%v obs=%#v", ok, o)
	}
	var in map[string]any
	d := json.NewDecoder(strings.NewReader(string(input)))
	d.UseNumber()
	if err := d.Decode(&in); err != nil {
		t.Fatal(err)
	}
	in["token_usage"] = map[string]any{"input_tokens": "0"}
	bad, _ := json.Marshal(in)
	missing, ok := Decode("codex", root, bad, cfg, time.Now())
	if !ok || missing.Diagnostic != "usage_unavailable" || len(missing.Data) != 0 {
		t.Fatalf("unsafe/missing usage diagnostic: %#v ok=%v", missing, ok)
	}
	delete(cfg.Hosts["codex"].Usage.Fields, "units")
	if _, ok := Decode("codex", root, input, cfg, time.Now()); ok {
		t.Fatal("emitted usage without a valid binding")
	}
}

func TestNativeInputBoundsAndToolIdentity(t *testing.T) {
	cfg := fixtureConfig(t)
	root := t.TempDir()
	makePayload := func(event, host string) []byte {
		t.Helper()
		value := map[string]any{"hook_event_name": event, "session_id": "s1", "cwd": root, "tool_use_id": "u1", "tool_name": "Bash", "agent_id": "child"}
		if host == "codex" {
			value["turn_id"] = "t1"
		}
		b, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	pre, ok := Decode("claude-code", root, makePayload("PreToolUse", "claude-code"), cfg, time.Unix(1, 0))
	if !ok {
		t.Fatal("Claude tool start rejected")
	}
	post, ok := Decode("claude-code", root, makePayload("PostToolUse", "claude-code"), cfg, time.Unix(2, 0))
	if !ok {
		t.Fatal("Claude tool end rejected")
	}
	if pre.ID == post.ID || pre.Attempt != "child" || pre.Provenance != "host" {
		t.Fatalf("tool identity was not phase-scoped/explicit: %#v %#v", pre, post)
	}
	codex, ok := Decode("codex", root, makePayload("PreToolUse", "codex"), cfg, time.Unix(1, 0))
	if !ok {
		t.Fatal("Codex tool start rejected")
	}
	if codex.Attempt != "" {
		t.Fatalf("Codex guessed direct caller from agent_id: %#v", codex)
	}
	duplicate := []byte(`{"hook_event_name":"Stop","session_id":"s1","cwd":"` + root + `","session_id":"s2"}`)
	if _, ok := Decode("codex", root, duplicate, cfg, time.Now()); ok {
		t.Fatal("accepted duplicate native JSON key")
	}
}

func TestNativeCWDUsesRealComponentContainment(t *testing.T) {
	cfg := fixtureConfig(t)
	root := t.TempDir()
	child := filepath.Join(root, "child")
	if err := os.Mkdir(child, 0o700); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	sibling := root + "-sibling"
	if err := os.Mkdir(sibling, 0o700); err != nil {
		t.Fatal(err)
	}
	check := func(cwd string, want bool) {
		t.Helper()
		payload, _ := json.Marshal(map[string]any{"hook_event_name": "SessionStart", "session_id": "s1", "cwd": cwd})
		_, ok := Decode("codex", root, payload, cfg, time.Now())
		if ok != want {
			t.Fatalf("cwd %q accepted=%v want=%v", cwd, ok, want)
		}
	}
	check(child, true)
	check(sibling, false)
	link := filepath.Join(root, "escape")
	if err := os.Symlink(outside, link); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	check(link, false)
}

func TestStageMatchingIgnoresNameProjectionAndPrefersClaudeSkill(t *testing.T) {
	cfg := fixtureConfig(t)
	cfg.Projection.Names = false
	cfg.Stages = map[string]config.Stage{
		"review":   {Start: &config.StageStart{Agent: "reviewer", Tool: "Skill"}},
		"validate": {Start: &config.StageStart{Skill: "validate"}},
	}
	root := t.TempDir()
	decode := func(host string, event map[string]any) string {
		t.Helper()
		event["cwd"] = root
		event["session_id"] = "s1"
		event["hook_event_name"] = "PreToolUse"
		event["tool_use_id"] = "u1"
		b, _ := json.Marshal(event)
		o, ok := Decode(host, root, b, cfg, time.Now())
		if !ok {
			t.Fatal("hook rejected")
		}
		return o.Stage
	}
	if got := decode("codex", map[string]any{"tool_name": "Skill", "tool_input": map[string]any{"skill": "validate"}}); got != "review" {
		t.Fatalf("Codex inferred skill identity: %q", got)
	}
	if got := decode("claude-code", map[string]any{"tool_name": "Skill", "tool_input": map[string]any{"skill": "validate", "args": "private"}}); got != "validate" {
		t.Fatalf("skill selector did not win: %q", got)
	}
	if got := decode("claude-code", map[string]any{"tool_name": "Skill", "tool_input": map[string]any{"args": "validate"}}); got != "review" {
		t.Fatalf("generic tool selector missing: %q", got)
	}
}
