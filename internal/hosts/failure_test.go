package hosts

import (
	"bytes"
	"encoding/gob"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"nodrail.local/observe/internal/model"
)

var errorTypes = []string{"interrupted", "timeout", "non_zero_exit", "not_found", "permission_denied", "_OTHER"}

func TestFailureTypeAndExitCode(t *testing.T) {
	for _, tc := range []struct {
		name, tool, text string
		interrupt        any
		want             string
		code             int64
	}{
		{"exit", "Bash", "Exit code 1\nsome output", nil, "non_zero_exit", 1},
		{"exit only", "Bash", "Exit code 127", false, "non_zero_exit", 127},
		{"exit crlf", "PowerShell", "Exit code 5\r\noutput", nil, "non_zero_exit", 5},
		{"windows status", "PowerShell", "Exit code 3221225786\n", nil, "non_zero_exit", 3221225786},
		{"exit too large", "Bash", "Exit code 4294967296", nil, "_OTHER", 0},
		{"exit zero is unknown", "Bash", "Exit code 0\n", nil, "_OTHER", 0},
		{"exit negative", "Bash", "Exit code -1\n", nil, "_OTHER", 0},
		{"exit with trailing text", "Bash", "Exit code 1 of 2\n", nil, "_OTHER", 0},
		{"exit on a later line", "Bash", "output\nExit code 1", nil, "_OTHER", 0},
		{"exit from another tool", "WebFetch", "Exit code 1\n", nil, "_OTHER", 0},
		{"timeout", "Bash", "Exit code 143\nCommand timed out after 2m 0s\noutput", nil, "timeout", 143},
		{"timeout without exit", "Bash", "Command timed out after 1.5s", nil, "timeout", 0},
		{"timeout quoted in output", "Bash", "Exit code 1\nlog: Command timed out after 2m", nil, "non_zero_exit", 1},
		{"timeout from another tool", "Read", "Command timed out after 2m", nil, "_OTHER", 0},
		{"timeout code", "WebFetch", "ETIMEDOUT: connect", nil, "timeout", 0},
		{"interrupt wins", "Bash", "Exit code 137\nCommand timed out after 2m", true, "interrupted", 137},
		{"interrupt wrong type", "Read", "stopped", "true", "_OTHER", 0},
		{"missing file", "Read", "ENOENT: no such file, open '/x'", nil, "not_found", 0},
		{"access", "Write", "EACCES: permission denied", nil, "permission_denied", 0},
		{"operation", "Write", "EPERM: operation not permitted", nil, "permission_denied", 0},
		{"code in the middle", "Read", "failed: ENOENT: x", nil, "_OTHER", 0},
		{"empty", "Bash", "", nil, "_OTHER", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var o model.Observation
			describeFailure(&o, map[string]any{"tool_name": tc.tool, "error": tc.text, "is_interrupt": tc.interrupt})
			if o.ErrorType != tc.want || o.ExitCode != tc.code || o.Program != "" {
				t.Fatalf("got %q %d %q", o.ErrorType, o.ExitCode, o.Program)
			}
		})
	}
	for _, in := range []map[string]any{{}, {"error": 7, "tool_name": "Bash", "tool_input": "x"}, {"error": []any{}, "tool_name": "Bash", "tool_input": map[string]any{"command": 1}}} {
		var o model.Observation
		describeFailure(&o, in)
		if o.ErrorType != "_OTHER" || o.ExitCode != 0 || o.Program != "" {
			t.Fatalf("unexpected details for %v: %#v", in, o)
		}
	}
}

func TestProgram(t *testing.T) {
	for command, want := range map[string]string{
		"npm test":                              "npm",
		"  go\ttest ./...\n":                    "go",
		"TOKEN=x A_1=\"a b\" npm ci":            "npm",
		"PATH+=:/opt npm ci":                    "npm",
		"/Users/someone/private/bin/python3 -V": "python3",
		`"/opt/My Tools/git" status`:            "git",
		`'git' status`:                          "git",
		`g\it status`:                           "git",
		"git \\\n status":                       "git",
		"TOKEN=x \\\n npm ci":                   "npm",
		"git log > out.txt 2>&1":                "git",
		"git log &> out.txt":                    "git",
		"git commit -m 'a; b | c && $(d)'":      "git",
		`git commit -m "a; b | c"`:              "git",
		`git commit -m "a \" ; b"`:              "git",
		"cd /private/place":                     "cd",

		// The program that failed is unknown.
		"cd x && npm test":          "",
		"git log | grep x":          "",
		"git log; npm test":         "",
		"git log\nnpm test":         "",
		"git log\rnpm test":         "",
		"npm start &":               "",
		"(git log)":                 "",
		"git log $(npm test)":       "",
		"git log \"$(npm test)\"":   "",
		"git log `npm test`":        "",
		"diff <(git log) x":         "",
		">/usr/bin/git other":       "",
		"</usr/bin/git other":       "",
		"git 'unterminated":         "",
		"git trailing\\":            "",
		"sudo git status":           "",
		"$TOOL status":              "",
		"TOKEN=git":                 "",
		"'TOKEN=x y'":               "",
		"/srv/git/":                 "",
		"git.exe":                   "",
		"GIT status":                "",
		"gi\x00t status":            "",
		"\xff\xfe":                  "",
		"":                          "",
		"acme-deploy --token abc":   "",
		"/home/someone/acme-deploy": "",
	} {
		if got := program(command); got != want {
			t.Errorf("program(%q) = %q, want %q", command, got, want)
		}
	}
}

func plantedSecrets() []string {
	// Assembled at run time so secret scanners do not flag this file.
	return []string{
		"gh" + "p_" + strings.Repeat("Ab1", 12), "AK" + "IA" + strings.Repeat("Q7", 8),
		"ey" + "JhbGciOi." + strings.Repeat("eyJz", 6) + ".c2ln", "sk-" + strings.Repeat("zZ9", 12),
		"-----BEGIN " + "PRIVATE KEY-----", "hunter2pass", "someone-private",
	}
}

func TestFailureDetailsNeverCarrySecrets(t *testing.T) {
	cfg := fixtureConfig(t)
	cfg.Projection.Failures = true
	root := t.TempDir()
	for _, secret := range plantedSecrets() {
		for _, command := range []string{
			secret, secret + " run", "/home/" + secret + "/tool", "/home/" + secret + "/git status", "TOKEN=" + secret + " npm ci",
			"TOKEN='" + secret + " git' " + secret, "curl -H 'Authorization: Bearer " + secret + "' https://u:" + secret + "@host.test/",
			"cd /home/" + secret + " && npm test", "echo " + secret + " | git x", "\"" + secret, "git\n" + secret, "$(" + secret + ")", "npm\x00" + secret,
		} {
			for _, text := range []string{
				secret, "Exit code 1\n" + secret, "Exit code " + secret, "Exit code 1" + secret, "ENOENT: " + secret,
				secret + ": failed", "Command timed out after " + secret, "Exit code 2\n" + strings.Repeat("x", 200_000) + secret,
			} {
				raw, _ := json.Marshal(map[string]any{"hook_event_name": "PostToolUseFailure", "session_id": "s1", "cwd": root,
					"tool_name": "Bash", "tool_use_id": "u1", "tool_input": map[string]any{"command": command}, "error": text})
				o, ok := Decode("claude-code", root, raw, cfg, time.Unix(1, 0))
				if !ok || !o.Failure || !slices.Contains(errorTypes, o.ErrorType) {
					t.Fatalf("event lost for a planted command")
				}
				// This is the value that reaches disk, before encryption.
				var disk bytes.Buffer
				if err := gob.NewEncoder(&disk).Encode(o); err != nil {
					t.Fatal(err)
				}
				if bytes.Contains(disk.Bytes(), []byte(secret)) || strings.Contains(fmt.Sprintf("%+v", o), secret) {
					t.Fatalf("observation carries planted text from %.80q", command)
				}
			}
		}
	}
}

func TestFailureDetailsAreOptIn(t *testing.T) {
	cfg := fixtureConfig(t)
	root := t.TempDir()
	decode := func(host, event string) model.Observation {
		raw, _ := json.Marshal(map[string]any{"hook_event_name": event, "session_id": "s1", "cwd": root, "tool_name": "Bash",
			"tool_use_id": "u1", "tool_input": map[string]any{"command": "npm test"}, "tool_response": "Exit code 1", "error": "Exit code 1"})
		o, _ := Decode(host, root, raw, cfg, time.Unix(1, 0))
		return o
	}
	off := decode("claude-code", "PostToolUseFailure")
	if !off.Failure || off.ErrorType != "" || off.ExitCode != 0 || off.Program != "" {
		t.Fatalf("details without opt-in: %#v", off)
	}
	cfg.Projection.Failures = true
	on := decode("claude-code", "PostToolUseFailure")
	if on.ErrorType != "non_zero_exit" || on.ExitCode != 1 || on.Program != "npm" {
		t.Fatalf("missing details: %#v", on)
	}
	if !bytes.Equal(off.Fingerprint, on.Fingerprint) {
		t.Fatal("the opt-in changed event identity")
	}
	for _, host := range []string{"claude-code", "codex"} {
		if o := decode(host, "PostToolUse"); o.Op == "" || o.Failure || o.ErrorType != "" || o.ExitCode != 0 || o.Program != "" {
			t.Fatalf("%s reported a failure for PostToolUse: %#v", host, o)
		}
	}
}

// Claude Code 2.1.358 sends the first form for a Read of a missing file.
func TestMissingFileFailure(t *testing.T) {
	for text, want := range map[string]string{
		"File does not exist. Note: your current working directory is /demo.": "not_found",
		"File does not exist.":                      "not_found",
		"ENOENT: no such file or directory":         "not_found",
		"File does not exist in the archive":        "_OTHER",
		"Upload failed. File does not exist.":       "_OTHER",
		"EACCES: permission denied, open '/demo/a'": "permission_denied",
	} {
		var o model.Observation
		describeFailure(&o, map[string]any{"tool_name": "Read", "error": text})
		if o.ErrorType != want {
			t.Errorf("%q = %q, want %q", text, o.ErrorType, want)
		}
	}
	var o model.Observation
	describeFailure(&o, map[string]any{"tool_name": "Bash", "error": "Exit code 1\nFile does not exist."})
	if o.ErrorType != "non_zero_exit" {
		t.Errorf("command output set the type: %q", o.ErrorType)
	}
}

func TestWrappedCommandHasNoProgram(t *testing.T) {
	for _, command := range []string{"sudo npm test", "timeout 60 npm test", "env CI=1 npm test", "/usr/bin/env npm test"} {
		if got := program(command); got != "" {
			t.Errorf("program(%q) = %q", command, got)
		}
	}
}

// Codex has no failure hook, so a payload with that name proves nothing.
func TestCodexFailurePayloadIsIgnored(t *testing.T) {
	cfg := fixtureConfig(t)
	cfg.Projection.Failures = true
	root := t.TempDir()
	raw, _ := json.Marshal(map[string]any{"hook_event_name": "PostToolUseFailure", "session_id": "s1", "cwd": root, "tool_name": "Bash",
		"tool_use_id": "u1", "tool_input": map[string]any{"command": "npm test"}, "error": "Exit code 1"})
	if _, ok := Decode("claude-code", root, raw, cfg, time.Unix(1, 0)); !ok {
		t.Fatal("the payload must be valid for Claude Code")
	}
	if o, ok := Decode("codex", root, raw, cfg, time.Unix(1, 0)); ok || o.Failure {
		t.Fatalf("codex failure was recorded: %#v", o)
	}
}

func FuzzFailure(f *testing.F) {
	f.Add("Bash", "Exit code 1\nx", "TOKEN=x npm test")
	f.Add("PowerShell", "Command timed out after 2m 0s", `"/a b/git" log 2>&1`)
	f.Add("Read", "ENOENT: x", "git $(x)")
	f.Add("Bash", "\xff", "'\\\"`\x00")
	f.Fuzz(func(t *testing.T, tool, text, command string) {
		var o model.Observation
		describeFailure(&o, map[string]any{"tool_name": tool, "error": text, "tool_input": map[string]any{"command": command}})
		if !slices.Contains(errorTypes, o.ErrorType) {
			t.Fatalf("open vocabulary: %q", o.ErrorType)
		}
		if o.Program != "" && (!programs[o.Program] || !strings.Contains(strings.NewReplacer("'", "", `"`, "", "\\", "", "\n", "").Replace(command), o.Program)) {
			t.Fatalf("program %q was not typed in %q", o.Program, command)
		}
		if o.ExitCode < 0 || o.ExitCode > 1<<32-1 || o.ExitCode != 0 && !strings.HasPrefix(text, "Exit code ") {
			t.Fatalf("invented exit code %d", o.ExitCode)
		}
		if !utf8.ValidString(o.Program) {
			t.Fatal("invalid text")
		}
		if o.Program != "" && program(command+"; other") != "" {
			t.Fatalf("a list named one program: %q", command)
		}
	})
}
