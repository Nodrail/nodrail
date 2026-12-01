// What hook tests share: a scratch git repository holding a rule file, and
// Claude Code's PreToolUse answer read back (silence is an allow).
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Commits everything in the repository, as someone with no signing set up. */
export function commitAll(repo: string, message = "one") {
  const git = (...args: string[]) => spawnSync("git", args, { cwd: repo });
  git("add", "-A");
  git(
    "-c",
    "user.email=t@example.com",
    "-c",
    "user.name=T",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "-m",
    message,
  );
}

/** A fresh git repository on `branch`, with `rules` in rules.yaml. */
export function scratchRepo(rules: string, prefix: string, branch: string) {
  const repo = mkdtempSync(join(tmpdir(), prefix));
  spawnSync("git", ["init", "-q", "-b", branch], { cwd: repo });
  const file = join(repo, "rules.yaml");
  writeFileSync(file, rules);
  return { repo, file };
}

export type Answer = {
  permissionDecision: string;
  permissionDecisionReason: string;
};

/** The hook's answer to a PreToolUse event; no output lets the call go ahead. */
export const hookAnswer = (stdout: string): Answer =>
  stdout
    ? (JSON.parse(stdout) as { hookSpecificOutput: Answer }).hookSpecificOutput
    : { permissionDecision: "allow", permissionDecisionReason: "" };

/** Every event a run ledger folder holds, file by file, in order. */
export function ledgerEvents(folder: string) {
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((name) => name.endsWith(".jsonl"))
    .flatMap((name) =>
      readFileSync(join(folder, name), "utf8")
        .split("\n")
        .filter(Boolean)
        .map(
          (line) =>
            (JSON.parse(line) as { event: Record<string, unknown> }).event,
        ),
    );
}
