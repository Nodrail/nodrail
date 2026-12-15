package tests

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"io"
	"io/fs"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
)

type pluginHooks struct {
	Hooks map[string][]struct {
		Hooks []struct{ Type, Command string }
	}
}

func checkMarketplace(t *testing.T, archive fs.FS, catalog, host, manifest string) {
	t.Helper()
	raw, err := fs.ReadFile(archive, catalog)
	if err != nil {
		t.Fatal(err)
	}
	var listing struct {
		Name    string
		Plugins []struct {
			Name   string
			Source json.RawMessage
		}
	}
	if err := json.Unmarshal(raw, &listing); err != nil || listing.Name != "nodrail-local" || len(listing.Plugins) != 1 || listing.Plugins[0].Name != "nodrail-observe" {
		t.Fatalf("invalid catalog %s: %v", catalog, err)
	}
	source := listing.Plugins[0].Source
	var path string
	if host == "codex" {
		var local struct{ Source, Path string }
		if err := json.Unmarshal(source, &local); err != nil || local.Source != "local" {
			t.Fatalf("invalid local Codex source: %s", source)
		}
		path = local.Path
	} else if err := json.Unmarshal(source, &path); err != nil {
		t.Fatal(err)
	}
	if path != "./"+host {
		t.Fatalf("%s points to %q instead of ./%s", catalog, path, host)
	}
	for _, entry := range []string{manifest, "hooks/hooks.json", "bin/nodrail"} {
		info, err := fs.Stat(archive, host+"/"+entry)
		if err != nil || !info.Mode().IsRegular() || (entry == "bin/nodrail" && info.Mode().Perm()&0o111 == 0) {
			t.Fatalf("missing or unusable %s/%s: %v", host, entry, err)
		}
	}
}

func TestPackagedPluginCommandsAreNeutral(t *testing.T) {
	root, err := filepath.Abs("..")
	if err != nil {
		t.Fatal(err)
	}
	dist := filepath.Join(t.TempDir(), "distribution with spaces")
	cmd := exec.Command(filepath.Join(root, "scripts", "package.sh"))
	cmd.Env = append(os.Environ(), "DIST_DIR="+dist)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("package: %v: %s", err, out)
	}
	target := runtime.GOOS + "-" + runtime.GOARCH
	for _, platform := range []string{"darwin-arm64", "darwin-amd64", "linux-arm64", "linux-amd64"} {
		t.Run(platform, func(t *testing.T) {
			market, err := zip.OpenReader(filepath.Join(dist, "nodrail-local-marketplace-0.1.0-"+platform+".zip"))
			if err != nil {
				t.Fatal(err)
			}
			defer market.Close()
			checkMarketplace(t, market, ".claude-plugin/marketplace.json", "claude-code", ".claude-plugin/plugin.json")
			checkMarketplace(t, market, ".agents/plugins/marketplace.json", "codex", "plugin.json")
		})
	}
	for _, host := range []string{"claude-code", "codex"} {
		archivePath := filepath.Join(dist, "nodrail-observe-"+host+"-0.1.0-"+target+".zip")
		archive, err := zip.OpenReader(archivePath)
		if err != nil {
			t.Fatal(err)
		}
		pluginRoot := filepath.Join(t.TempDir(), "plugin root with spaces")
		for _, f := range archive.File {
			path := filepath.Join(pluginRoot, filepath.FromSlash(f.Name))
			if f.FileInfo().IsDir() {
				if err = os.MkdirAll(path, 0o755); err != nil {
					t.Fatal(err)
				}
				continue
			}
			if err = os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
				t.Fatal(err)
			}
			src, e := f.Open()
			if e != nil {
				t.Fatal(e)
			}
			mode := f.Mode().Perm()
			if mode == 0 {
				mode = 0o644
			}
			dst, e := os.OpenFile(path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, mode)
			if e != nil {
				t.Fatal(e)
			}
			_, e = io.Copy(dst, src)
			src.Close()
			dst.Close()
			if e != nil {
				t.Fatal(e)
			}
		}
		archive.Close()
		manifest := filepath.Join(pluginRoot, ".claude-plugin", "plugin.json")
		if host == "codex" {
			manifest = filepath.Join(pluginRoot, "plugin.json")
		}
		data, err := os.ReadFile(manifest)
		if err != nil {
			t.Fatal(err)
		}
		var identity struct {
			Name, Version string
			Extensions    struct {
				OpenAI struct{ Hooks string } `json:"com.openai"`
			} `json:"extensions"`
		}
		if err = json.Unmarshal(data, &identity); err != nil {
			t.Fatal(err)
		}
		if identity.Name != "nodrail-observe" || identity.Version != "0.1.0" {
			t.Fatalf("unexpected %s manifest: %s", host, data)
		}
		if host == "codex" && identity.Extensions.OpenAI.Hooks != "./hooks/hooks.json" {
			t.Fatalf("Codex must explicitly select its tested hooks file: %s", data)
		}
		if host == "codex" {
			if _, e := os.Stat(filepath.Join(pluginRoot, ".codex-plugin", "plugin.json")); !os.IsNotExist(e) {
				t.Fatalf("unexpected compatibility manifest could create a second discovery route: %v", e)
			}
		}
		hooksPath := filepath.Join(pluginRoot, "hooks", "hooks.json")
		hooksBytes, err := os.ReadFile(hooksPath)
		if err != nil {
			t.Fatal(err)
		}
		var hooks pluginHooks
		if err = json.Unmarshal(hooksBytes, &hooks); err != nil {
			t.Fatal(err)
		}
		if len(hooks.Hooks) == 0 {
			t.Fatalf("%s has no hooks", host)
		}
		seen := map[string]bool{}
		commands := map[string]string{}
		for event, groups := range hooks.Hooks {
			if seen[event] {
				t.Fatalf("%s registered %s more than once", host, event)
			}
			seen[event] = true
			if len(groups) != 1 || len(groups[0].Hooks) != 1 {
				t.Fatalf("%s %s has duplicate hook registration", host, event)
			}
			hook := groups[0].Hooks[0]
			variable, arg := "${PLUGIN_ROOT}", "codex"
			if host == "claude-code" {
				variable, arg = "${CLAUDE_PLUGIN_ROOT}", "claude-code"
			}
			want := "\"" + variable + "/bin/nodrail\" hook " + arg
			if hook.Type != "command" || hook.Command != want {
				t.Fatalf("%s %s command=%q want %q", host, event, hook.Command, want)
			}
			binary := filepath.Join(pluginRoot, "bin", "nodrail")
			if st, e := os.Stat(binary); e != nil || st.Mode().Perm()&0o111 == 0 {
				t.Fatalf("bundled executable mode: %v", e)
			}
			commands[event] = hook.Command
		}
		t.Run(host+"-stages", func(t *testing.T) { exerciseStageHooks(t, host, pluginRoot, commands) })
		// Execute the actual manifest command for each event in the supplied
		// fixture, one process per event, against a private root and loopback sink.
		root := filepath.Join(t.TempDir(), "project root with spaces")
		if err = os.MkdirAll(root, 0o700); err != nil {
			t.Fatal(err)
		}
		configPath := filepath.Join(root, "nodrail.yaml")
		if err = os.WriteFile(configPath, readLifeFixture(t, "nodrail.yaml"), 0o600); err != nil {
			t.Fatal(err)
		}
		const work = "demo-42"
		sink := collector(work)
		sink.adapter = host
		server := httptest.NewServer(sink)
		defer server.Close()
		state := filepath.Join(t.TempDir(), "state")
		env := []string{"PATH=" + os.Getenv("PATH"), "NODRAIL_CONFIG=" + configPath, "NODRAIL_ROOT=" + root, "NODRAIL_STATE_DIR=" + state, "NODRAIL_OTLP_ENDPOINT=" + server.URL, "NODRAIL_OTLP_TOKEN=", "SAMPLE_WORK=" + work, "SAMPLE_PRIVATE=CANARY_PRIVATE", "SAMPLE_REV=sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", variableName(host) + "=" + pluginRoot}
		for _, row := range bytes.Split(bytes.TrimSpace(readLifeFixture(t, host+".jsonl")), []byte("\n")) {
			var payload map[string]any
			if err = json.Unmarshal(row, &payload); err != nil {
				t.Fatal(err)
			}
			payload["cwd"] = root
			body, e := json.Marshal(payload)
			if e != nil {
				t.Fatal(e)
			}
			event, _ := payload["hook_event_name"].(string)
			command, ok := commands[event]
			if !ok {
				t.Fatalf("%s fixture event %s has no package hook", host, event)
			}
			run := exec.Command("sh", "-c", command)
			run.Dir = root
			run.Env = env
			run.Stdin = bytes.NewReader(body)
			out, e := run.CombinedOutput()
			if e != nil || string(out) != "{}\n" {
				t.Fatalf("%s %s packaged fixture command: %v output=%q", host, event, e, out)
			}
		}
		timedFlush(t, filepath.Join(pluginRoot, "bin", "nodrail"), env, sink, func() bool {
			return sink.spans["nodrail.session"] > 0 && sink.metrics["sample.elapsed"] > 0 && sink.metrics["sample.claims"] > 0 && sink.metrics["sample.issues"] > 0
		})
		waitForPackagedDrain(t, state, filepath.Join(pluginRoot, "bin", "nodrail"), configPath, env)
		sink.Lock()
		logs := 0
		for _, n := range sink.events {
			logs += n
		}
		valid := logs == 8 && sink.spans["nodrail.session"] == 1 && sink.spans["nodrail.attempt"] == 1 && sink.spans["nodrail.tool"] == 1 &&
			sink.metrics["sample.elapsed"] == 1 && sink.metrics["sample.claims"] == 1 && sink.metrics["sample.issues"] == 1 && !sink.invalid
		t.Logf("%s packaged hooks: logs=%d spans=%v metrics=%v invalid=%t", host, logs, sink.spans, sink.metrics, sink.invalid)
		sink.Unlock()
		if !valid {
			t.Fatalf("%s packaged fixture OTLP mismatch", host)
		}
	}
}

func variableName(host string) string {
	if host == "claude-code" {
		return "CLAUDE_PLUGIN_ROOT"
	}
	return "PLUGIN_ROOT"
}
