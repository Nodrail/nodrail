package hosts

import (
	"regexp"
	"strconv"
	"strings"

	"nodrail.local/observe/internal/model"
)

// Whole line the host inserts when it stops a command. The words are matched,
// never copied.
var timeoutLine = regexp.MustCompile(`(?m)^Command timed out after [0-9][0-9.hms ]*\r?$`)
var assignment = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*\+?=`)

// System error codes that tools put first, as in "ENOENT: no such file".
var systemErrors = map[string]string{
	"ENOENT": "not_found", "EACCES": "permission_denied", "EPERM": "permission_denied", "ETIMEDOUT": "timeout",
}

// Claude Code starts the error with this sentence when a file is missing. The
// rest of the message holds the working directory.
const missingFile = "File does not exist."

// Only names on this list are exported. The first word of a command can be a
// path, a private script or a pasted secret, so anything else stays absent.
var programs = func() map[string]bool {
	m := map[string]bool{}
	for _, name := range strings.Fields(`
		ansible ansible-playbook apt apt-get awk aws az bash bazel biome black brew bun bundle cargo cat cd chmod
		clang cmake composer cp curl deno diff docker docker-compose dotnet eslint find flake8 gcc gcloud gh git
		glab go gofmt golangci-lint gradle gradlew grep helm java javac jest jq just kubectl ln ls make mkdir mv
		mvn mvnw mypy mysql ninja node npm npx perl php pip pip3 playwright pnpm podman poetry pre-commit prettier
		psql pytest python python3 rake redis-cli rg rm rsync ruby ruff rustc rustup scp sed sh sqlite3 ssh swift
		tar terraform test tofu touch tox tsc uv uvx vite vitest wget xcodebuild yarn zsh`) {
		m[name] = true
	}
	return m
}()

// describeFailure reduces a failed call to a closed error type, a number and a
// listed program name. No part of the error text or command is kept.
func describeFailure(o *model.Observation, in map[string]any) {
	text := str(in, "error")
	tool := str(in, "tool_name")
	shell := tool == "Bash" || tool == "PowerShell"
	if shell {
		first, _, _ := strings.Cut(text, "\n")
		if digits, ok := strings.CutPrefix(strings.TrimSuffix(first, "\r"), "Exit code "); ok {
			// Zero stays absent. A failed call cannot have exited cleanly.
			code, err := strconv.ParseUint(digits, 10, 32)
			if err == nil {
				o.ExitCode = int64(code)
			}
		}
		args, _ := in["tool_input"].(map[string]any)
		o.Program = program(str(args, "command"))
	}
	prefix, _, _ := strings.Cut(text, ":")
	switch {
	case in["is_interrupt"] == true:
		o.ErrorType = "interrupted"
	case shell && timeoutLine.MatchString(text):
		o.ErrorType = "timeout"
	case o.ExitCode != 0:
		o.ErrorType = "non_zero_exit"
	case systemErrors[prefix] != "":
		o.ErrorType = systemErrors[prefix]
	case strings.HasPrefix(text, missingFile):
		o.ErrorType = "not_found"
	default:
		o.ErrorType = "_OTHER"
	}
}

// program names the executable of one simple command. In a pipeline, list or
// substitution the failing program is unknown, so the result is empty.
func program(command string) string {
	command = strings.TrimSpace(command)
	var word []byte
	var name string
	var quote byte
	found := false
	endWord := func() {
		if !found && len(word) > 0 && !assignment.Match(word) {
			name, found = string(word), true
		}
		word = word[:0]
	}
	for i := 0; i < len(command); i++ {
		c := command[i]
		switch {
		case quote == '\'':
			if c == quote {
				quote = 0
				continue
			}
		case c == '`' || c == '$' && i+1 < len(command) && command[i+1] == '(':
			return ""
		case c == '\\':
			i++
			if i == len(command) {
				return ""
			}
			if c = command[i]; c == '\n' {
				continue
			}
		case quote == '"':
			if c == quote {
				quote = 0
				continue
			}
		case !found && (c == '<' || c == '>'):
			// A redirection target before the program is not the program.
			return ""
		case c == '\'' || c == '"':
			quote = c
			continue
		case c == ' ' || c == '\t':
			endWord()
			continue
		case strings.IndexByte(";|()\n\r", c) >= 0:
			return ""
		case c == '&':
			// Only redirections such as 2>&1 and &>file keep one command.
			if !(i > 0 && command[i-1] == '>') && !(i+1 < len(command) && command[i+1] == '>') {
				return ""
			}
		}
		if !found {
			word = append(word, c)
		}
	}
	if quote != 0 {
		return ""
	}
	endWord()
	name = name[strings.LastIndexByte(name, '/')+1:]
	if !programs[name] {
		return ""
	}
	return name
}
