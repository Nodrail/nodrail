package tests

import (
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestHookNeutral(t *testing.T) {
	root := t.TempDir()
	binary := filepath.Join(root, "nodrail")
	build := exec.Command("go", "build", "-o", binary, "../cmd/nodrail")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build plugin executable: %v: %s", err, out)
	}
	for _, host := range []string{"claude-code", "codex"} {
		cmd := exec.Command(binary, "hook", host)
		cmd.Stdin = strings.NewReader(`{"hook_event_name":"SessionStart","session_id":"fixture"}`)
		cmd.Env = []string{"NODRAIL_CONFIG=", "NODRAIL_ROOT="}
		if out, err := cmd.CombinedOutput(); err != nil || string(out) != "{}\n" {
			t.Fatalf("%s hook: %v: %q", host, err, out)
		}
	}
}
