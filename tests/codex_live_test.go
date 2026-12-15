package tests

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestLiveCodex(t *testing.T) {
	if os.Getenv("NODRAIL_TEST_CODEX_LIVE") != "1" {
		t.Skip("opt in with make e2e-codex")
	}
	profile, workspace, model := os.Getenv("NODRAIL_TEST_CODEX_HOME"), os.Getenv("NODRAIL_TEST_CODEX_ROOT"), os.Getenv("NODRAIL_TEST_CODEX_MODEL")
	if !filepath.IsAbs(profile) || !filepath.IsAbs(workspace) || model == "" {
		t.Fatal("set disposable NODRAIL_TEST_CODEX_HOME, NODRAIL_TEST_CODEX_ROOT and NODRAIL_TEST_CODEX_MODEL")
	}
	profile, err := filepath.EvalSymlinks(profile)
	if err != nil {
		t.Fatal("disposable profile is unavailable")
	}
	normal, err := os.UserHomeDir()
	if err != nil {
		t.Fatal("user home is unavailable")
	}
	normalProfile := filepath.Join(normal, ".codex")
	normalBase := os.Getenv("CODEX_HOME")
	if resolved, err := filepath.EvalSymlinks(normalProfile); err == nil {
		normalProfile = resolved
	}
	if resolved, err := filepath.EvalSymlinks(normalBase); err == nil {
		normalBase = resolved
	}
	if profile == normalProfile || profile == normalBase {
		t.Fatal("use a separate disposable profile")
	}
	marker, err := os.ReadFile(filepath.Join(workspace, "marker.txt"))
	if err != nil || string(bytes.TrimSpace(marker)) != "NODRAIL_TEST_MARKER_742" {
		t.Fatal("expected a disposable smoke-test workspace and marker")
	}
	artifact, err := filepath.Abs(filepath.Join("..", "dist"))
	if err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(artifact, "nodrail-observe-0.1.1-"+runtime.GOOS+"-"+runtime.GOARCH)
	if _, err := os.Stat(bin); err != nil {
		t.Fatal("run make package and install the native Codex package first")
	}
	var suffix [8]byte
	if _, err := rand.Read(suffix[:]); err != nil {
		t.Fatal(err)
	}
	work := "observe-live-" + hex.EncodeToString(suffix[:])
	root := t.TempDir()
	config := filepath.Join(root, "nodrail.yaml")
	if err := os.WriteFile(config, readLifeFixture(t, "nodrail.yaml"), 0600); err != nil {
		t.Fatal(err)
	}
	sink := collector(work)
	receiver := httptest.NewServer(sink)
	defer receiver.Close()
	env := isolatedCodexEnv(map[string]string{"CODEX_HOME": profile, "NODRAIL_ROOT": workspace, "NODRAIL_CONFIG": config,
		"NODRAIL_STATE_DIR": filepath.Join(root, "state"), "NODRAIL_OTLP_ENDPOINT": receiver.URL,
		"SAMPLE_WORK": work, "SAMPLE_REV": "sha256:" + strings.Repeat("a", 64)})
	discovered, trusted, err := codexHookInventory(isolatedCodexEnv(map[string]string{"CODEX_HOME": profile}), workspace, profile, bin)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("installed hook inventory: discovered=%d trusted=%d", discovered, trusted)
	if discovered != 8 {
		t.Fatal("packaged Codex hook discovery did not expose all eight commands")
	}
	authCtx, stopAuth := context.WithTimeout(context.Background(), 10*time.Second)
	defer stopAuth()
	status := exec.CommandContext(authCtx, "codex", "login", "status")
	status.Env = env
	if status.Run() != nil {
		t.Fatal("BLOCKED: disposable Codex profile needs supported login")
	}
	if trusted != discovered {
		t.Fatal("BLOCKED: review the installed commands via /hooks in the disposable Codex profile")
	}
	prompt := "Run cat marker.txt with a shell tool in this workspace. Spawn exactly one read-only subagent and ask it to run cat marker.txt with its own shell tool and report the marker. Wait until the child completes before you reply. Reply with only the marker. Do not edit files, use network tools, invoke Nodrail, or start more agents."
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	started := time.Now()
	cmd := exec.CommandContext(ctx, "codex", "exec", "--ephemeral", "--json", "--sandbox", "workspace-write", "--cd", workspace, "--model", model, prompt)
	cmd.Env, cmd.Dir = env, workspace
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	t.Logf("starting authenticated synthetic invocation with %s", model)
	result, err := cmd.Output()
	if err != nil {
		t.Fatalf("Codex exited before smoke proof: %v (hook trust warning=%t)", err, bytes.Contains(bytes.ToLower(stderr.Bytes()), []byte("hook")))
	}
	var tool, child, markerSeen bool
	successfulShells, shellFailures := 0, 0
	for _, line := range bytes.Split(result, []byte("\n")) {
		if len(line) == 0 {
			continue
		}
		var event struct {
			Type string
			Item struct {
				Type, Text string
				ExitCode   *int `json:"exit_code"`
			}
		}
		if json.Unmarshal(line, &event) != nil {
			t.Fatal("invalid Codex JSON event stream")
		}
		if event.Type == "item.completed" && event.Item.Type == "command_execution" {
			tool = true
			if event.Item.ExitCode != nil && *event.Item.ExitCode == 0 {
				successfulShells++
			} else {
				shellFailures++
			}
		}
		if strings.Contains(event.Item.Type, "collab") || strings.Contains(event.Item.Type, "agent_tool") {
			child = true
		}
		if event.Item.Type == "agent_message" && strings.TrimSpace(event.Item.Text) == "NODRAIL_TEST_MARKER_742" {
			markerSeen = true
		}
	}
	sink.Lock()
	autoCount := sink.total
	sink.Unlock()
	timedFlush(t, bin, env, sink, func() bool {
		return sink.spans["nodrail.attempt"] > 0 && sink.spans["nodrail.tool"] > 0 && sink.metrics["sample.elapsed"] > 0
	})
	sink.Lock()
	defer sink.Unlock()
	ver, _ := exec.Command("codex", "--version").Output()
	t.Logf("version=%s duration=%s automatic_requests=%d host_tool=%t host_child=%t marker=%t shell_success=%d shell_failure=%d logs=%v spans=%v metrics=%v",
		strings.TrimSpace(string(ver)), time.Since(started).Round(time.Millisecond), autoCount, tool, child, markerSeen, successfulShells, shellFailures, sink.events, sink.spans, sink.metrics)
	if !tool || successfulShells == 0 || !child || !markerSeen || sink.invalid || sink.events["nodrail.session.start"] != 1 || sink.events["nodrail.attempt.start"] < 1 || sink.events["nodrail.attempt.end"] < 1 ||
		sink.spans["nodrail.tool"] < 1 || sink.spans["nodrail.attempt"] < 1 || sink.metrics["sample.elapsed"] < 1 {
		t.Fatal("live run did not satisfy the Codex witness and OTLP assertions")
	}
}

func isolatedCodexEnv(values map[string]string) []string {
	var env []string
	for _, name := range []string{"PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "LC_ALL", "TMPDIR", "SSL_CERT_DIR", "SSL_CERT_FILE"} {
		if value, ok := os.LookupEnv(name); ok {
			env = append(env, name+"="+value)
		}
	}
	for k, v := range values {
		env = append(env, k+"="+v)
	}
	return env
}

func codexHookInventory(env []string, workspace, profile, binary string) (int, int, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "codex", "app-server", "--listen", "stdio://")
	cmd.Dir, cmd.Env = workspace, env
	in, err := cmd.StdinPipe()
	if err != nil {
		return 0, 0, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		return 0, 0, err
	}
	if err = cmd.Start(); err != nil {
		return 0, 0, err
	}
	defer func() { in.Close(); _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	encoder, scanner := json.NewEncoder(in), bufio.NewScanner(out)
	scanner.Buffer(make([]byte, 4096), 1<<20)
	rpc := func(id int, method string, params any, target any) error {
		request := map[string]any{"jsonrpc": "2.0", "method": method, "params": params}
		if id != 0 {
			request["id"] = id
		}
		if err := encoder.Encode(request); err != nil || id == 0 {
			return err
		}
		for scanner.Scan() {
			var response struct {
				ID     int
				Result json.RawMessage
				Error  json.RawMessage
			}
			if json.Unmarshal(scanner.Bytes(), &response) != nil || response.ID != id {
				continue
			}
			if len(response.Error) > 0 {
				return errors.New("Codex rejected hook inventory request")
			}
			return json.Unmarshal(response.Result, target)
		}
		return errors.New("Codex hook inventory did not respond")
	}
	var ready json.RawMessage
	if err = rpc(1, "initialize", map[string]any{
		"clientInfo":   map[string]string{"name": "nodrail-smoke", "version": "0.1.0"},
		"capabilities": map[string]bool{"experimentalApi": true},
	}, &ready); err != nil {
		return 0, 0, err
	}
	if err = rpc(0, "initialized", map[string]any{}, nil); err != nil {
		return 0, 0, err
	}
	var thread struct{ Thread struct{ ID string } }
	if err = rpc(2, "thread/start", map[string]any{"cwd": workspace, "ephemeral": true, "sandbox": "workspace-write"}, &thread); err != nil {
		return 0, 0, err
	}
	var inventory struct {
		Data []struct {
			Hooks []struct {
				PluginID, Source, SourcePath, Command, TrustStatus, EventName string
				Enabled                                                       bool
			}
		}
	}
	if err = rpc(3, "hooks/list", map[string]string{"threadId": thread.Thread.ID}, &inventory); err != nil {
		return 0, 0, err
	}
	discovered, trusted := 0, 0
	seen := map[string]bool{}
	for _, entry := range inventory.Data {
		for _, h := range entry.Hooks {
			if h.Source != "plugin" || h.PluginID != "nodrail-observe@nodrail-local" {
				continue
			}
			bundle := filepath.Join(filepath.Dir(filepath.Dir(h.SourcePath)), "bin", "nodrail")
			if seen[h.EventName] || !h.Enabled || !strings.HasPrefix(h.SourcePath, filepath.Join(profile, "plugins", "cache")+string(filepath.Separator)) ||
				h.Command != strconv.Quote(bundle)+" hook codex" {
				return 0, 0, errors.New("installed Codex command differs from the expected packaged hook")
			}
			seen[h.EventName] = true
			if discovered == 0 {
				for _, path := range []string{bundle, binary} {
					f, err := os.Open(path)
					if err != nil {
						return 0, 0, errors.New("installed Codex binary is unavailable")
					}
					contents, err := io.ReadAll(io.LimitReader(f, 32<<20))
					f.Close()
					if err != nil {
						return 0, 0, err
					}
					if path == bundle {
						ready = contents
					} else if !bytes.Equal(ready, contents) {
						return 0, 0, errors.New("Codex plugin binary differs from the current build")
					}
				}
			}
			discovered++
			if h.TrustStatus == "trusted" {
				trusted++
			}
		}
	}
	return discovered, trusted, nil
}
