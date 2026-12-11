// `op: matches` (engine 8): a pattern against a text, or any text of a
// list, and the words of a shell command, which the engine reads from the
// command itself. The push guard every pushing pack and module shares is
// its first use.
import { describe, expect, test } from "vitest";
import { describeToolCall } from "../src/actions.ts";
import { classifyCommand, commandWords, plainWords } from "../src/commands.ts";
import { evaluate, type EvaluatedRule } from "../src/evaluator.ts";
import { toDescriptor } from "../src/local-hook.ts";
import { condition } from "../src/policy-schema.ts";
import { renderPolicies } from "../src/render.ts";
import { simulate } from "../src/simulator.ts";
import {
  compilePolicies,
  ENGINE_VERSION,
  PUSH_GUARD_WORDS,
  pushGuardRules,
  starterPacks,
} from "../src/yaml.ts";

const compiled = (text: string) => {
  const result = compilePolicies([{ name: "a.yaml", text }]);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.document;
};

const decide = (document: ReturnType<typeof compiled>, command: string) =>
  simulate({
    document,
    descriptor: toDescriptor(describeToolCall("Bash", { command })!),
    now: new Date(),
  }).outcome;

describe("a command's words", () => {
  test.each([
    "git push origin feat",
    `git commit -m "two words" -m 'it''s' -m 'say "hi"'`,
    "git push origin 'feat:main'",
    'echo "tab\there" "ünïcode ✓"',
    "rtk git push origin feat --force",
    "nohup git push origin +feat",
  ])("read back exactly as the program gets them: %s", (line) => {
    const shape = classifyCommand(line);
    expect(shape.operation).toBe("command.run");
    expect(commandWords(shape.text)).toEqual(plainWords(line));
  });

  test("text no command is spelled as has no words", () => {
    for (const text of [
      "",
      'a "open',
      "a  b",
      "a ",
      'a"b',
      "a 'b'",
      '"a"b',
      '"\\x"',
    ])
      expect(commandWords(text), text).toBeNull();
    expect(commandWords("a ".repeat(600).trim())).toBeNull();
  });
});

describe("op: matches", () => {
  const rule = (
    effect: "allow" | "deny",
    value: string | string[],
    field = "words",
  ): EvaluatedRule => ({
    logicalRuleId: `r-${effect}`,
    agentId: null,
    installationId: null,
    toolKey: "shell",
    operationKey: "command.run",
    effect,
    resource: { kind: "command", match: "any" },
    conditions: [{ field, op: "matches", value }],
    expiresAt: null,
  });
  const call = (command: string, params: Record<string, unknown> = {}) => ({
    ...toDescriptor(describeToolCall("Bash", { command })!),
    params: {
      ...toDescriptor(describeToolCall("Bash", { command })!).params,
      ...params,
    },
  });
  const now = new Date();

  test("any word against any pattern: *, ? and sets, case kept", () => {
    const outcome = (command: string, value: string | string[]) =>
      evaluate(call(command), [rule("deny", value)], now).outcome;
    expect(outcome("git push origin feat:main", "*:*")).toBe("deny");
    expect(outcome("git push origin feat", "*:*")).toBe("none");
    expect(outcome("ls -lf x", "-[!-]*f*")).toBe("deny");
    expect(outcome("ls --follow-tags", "-[!-]*f*")).toBe("none");
    expect(outcome("git push origin v1", "v?")).toBe("deny");
    expect(outcome("git push origin Main", "main")).toBe("none");
    expect(outcome("git push origin x", ["main", "x"])).toBe("deny");
    expect(outcome("git push origin x", "[a-c]")).toBe("none");
    expect(outcome("git push origin b", "[a-c]")).toBe("deny");
  });

  test("the words are the command's own, whatever a caller sends", () => {
    const sent = call("git push origin feat:main", { words: ["safe"] });
    expect(evaluate(sent, [rule("deny", "*:*")], now).outcome).toBe("deny");
    const hidden = call("git push origin feat", { words: ["x:y"] });
    expect(evaluate(hidden, [rule("deny", "*:*")], now).outcome).toBe("none");
  });

  test("each part of a chain is judged by its own words", () => {
    const document = compiled(
      `- required_engine_version: 8\n- rule: Push\n  command: { prefix: git push origin }\n  effect: allow\n- rule: Status\n  command: git status\n  effect: allow\n${pushGuardRules({ list: "never", rule: "Guard" })}`,
    );
    expect(decide(document, "git status && git push origin feat")).toBe(
      "allow",
    );
    expect(decide(document, "git status && git push origin feat:main")).toBe(
      "deny",
    );
  });

  test("a text field, and a field that isn't text, which never helps an allow", () => {
    const text = call("ls", { branch: "main" });
    expect(evaluate(text, [rule("deny", "ma*", "branch")], now).outcome).toBe(
      "deny",
    );
    const number = call("ls", { branch: 5 });
    expect(evaluate(number, [rule("allow", "*", "branch")], now).outcome).toBe(
      "none",
    );
    expect(evaluate(number, [rule("deny", "*", "branch")], now).outcome).toBe(
      "deny",
    );
    // A command judged whole has no words: denies on them still apply.
    const whole = {
      ...call("ls"),
      operationKey: "command.compound",
    };
    expect(
      evaluate(
        whole,
        [{ ...rule("allow", "*"), operationKey: "command.compound" }],
        now,
      ).outcome,
    ).toBe("none");
    expect(
      evaluate(
        whole,
        [{ ...rule("deny", "x"), operationKey: "command.compound" }],
        now,
      ).outcome,
    ).toBe("deny");
  });

  test("the schema takes one pattern or a list of them, never empty or a number", () => {
    const ok = (value: unknown) =>
      condition.safeParse({ field: "words", op: "matches", value }).success;
    expect(ok("*:*")).toBe(true);
    expect(ok(["-*", "+*"])).toBe(true);
    expect(ok("")).toBe(false);
    expect(ok(5)).toBe(false);
    expect(ok(["-*", 5])).toBe(false);
    expect(ok([])).toBe(false);
  });
});

describe("in rule files", () => {
  const LIST = `- list: never\n  items: ["-*", "*:*"]\n`;
  const RULE = `- rule: Guard\n  command: { prefix: git push }\n  condition:\n    - { field: words, op: matches, list: never }\n  effect: deny\n`;

  test("needs engine version 8, so older engines refuse the file", () => {
    expect(ENGINE_VERSION).toBeGreaterThanOrEqual(8);
    const low = compilePolicies([
      { name: "a.yaml", text: `- required_engine_version: 7\n${LIST}${RULE}` },
    ]);
    expect(JSON.stringify(!low.ok && low.issues)).toContain(
      "op: matches needs required_engine_version: 8",
    );
    const inline = compilePolicies([
      {
        name: "a.yaml",
        text: `- rule: Guard\n  command: { prefix: git push }\n  condition:\n    - { field: words, op: matches, value: "*:*" }\n  effect: deny\n`,
      },
    ]);
    expect(inline.ok).toBe(false);
  });

  test("a list is one condition, so one rule per command form", () => {
    const document = compiled(`- required_engine_version: 8\n${LIST}${RULE}`);
    expect(document.rules).toHaveLength(2);
    expect(document.rules[0]!.conditions).toEqual([
      { field: "words", op: "matches", value: ["-*", "*:*"] },
    ]);
    const empty = compilePolicies([
      {
        name: "a.yaml",
        text: `- required_engine_version: 8\n- list: never\n  items: []\n${RULE}`,
      },
    ]);
    expect(JSON.stringify(!empty.ok && empty.issues)).toContain(
      "needs 1 to 50 patterns",
    );
    const many = Array.from({ length: 51 }, (_, at) => `"p${at}"`).join(", ");
    const over = compilePolicies([
      {
        name: "a.yaml",
        text: `- required_engine_version: 8\n- list: never\n  items: [${many}]\n${RULE}`,
      },
    ]);
    expect(over.ok).toBe(false);
  });

  test("renders back with the level it needs", () => {
    const document = compiled(`- required_engine_version: 8\n${LIST}${RULE}`);
    const text = renderPolicies(document);
    expect(text).toContain("required_engine_version: 8");
    const again = compiled(text);
    expect(again.rules).toEqual(document.rules);
  });
});

/** Pushes a shell turns into another word before git reads it. */
const SHELL_EXPANDED = [
  "git push origin ma?n",
  "git push origin mas[t]er",
  "git push origin feat ?-force",
  "git push origin [+]feat",
  "git push origin {main,}",
  "git push origin ma{i,}n",
  "git push origin $VAR",
  "git push origin ${VAR}",
  "git push origin ma\\in",
  "git push origin 'ma\\in'",
  "git push origin ~x",
  "git push origin ~",
  "git push origin `echo main`",
  "git push origin $(echo main)",
  "git push origin feat*",
];

describe("the shared push guard", () => {
  const repoWork = compiled(starterPacks["repo-work"].text);

  test("a word that isn't a plain ref name is denied, whatever the shell makes of it", () => {
    const words = compiled(
      `- required_engine_version: 8\n${pushGuardRules({ list: "l", rule: "r" })}`,
    ).rules[0]!.conditions[0]!.value as string[];
    const plain = words.at(-1)!;
    expect(plain).toBe("*[!A-Za-z0-9._/-]*");
    // Each refused word holds a character a plain ref name never has; a
    // quoted word the shell hands over plain (`'main'`) is read as main.
    for (const word of ["ma?n", "[+]feat", "{main,}", "~x", "ma\\in", "a b"])
      expect(
        commandWords(`git push origin ${JSON.stringify(word)}`)?.at(-1),
      ).toBe(word);
    expect(decide(repoWork, "git push origin 'main'")).toBe("deny");
    expect(decide(repoWork, 'git push origin "feat"')).toBe("allow");
  });

  test("is one list", () => {
    expect(pushGuardRules({ list: "l", rule: "r" })).toContain(
      PUSH_GUARD_WORDS.map((word) => `    - "${word}"`).join("\n"),
    );
    expect(starterPacks["repo-work"].text).toContain(
      pushGuardRules({
        list: "push_never_words",
        rule: "Never push to main, force, delete or mirror",
      }),
    );
  });

  test.each([
    "git push origin feat:main",
    "git push origin HEAD:refs/heads/main",
    "git push origin +feat:main",
    "git push origin +feat",
    "git push origin main~0:refs/heads/main",
    "git push origin :main",
    "git push origin -d main",
    "git push origin --delete feat",
    "git push origin --del feat",
    "git push origin feat --force",
    "git push origin feat -f",
    "git push origin feat -uf",
    "git push origin --force-with-lease",
    "git push origin feat --force-with-lease=feat:abc",
    "git push origin feat --force-if-includes",
    "git push origin --mirror",
    "git push origin --mir",
    "git push origin --all",
    "git push origin --branches",
    "git push origin --tags",
    "git push origin --prune feat",
    "git push origin -o x main",
    "git push origin feat --repo=https://example.com/x.git",
    "git push origin --receive-pack=x feat",
    "git push origin -- main",
    "git push origin main",
    "git push origin master",
    "git push origin feat main",
    "git push origin main~1",
    "git push origin main@{1}",
    "git push origin HEAD",
    "git push origin HEAD~0",
    "git push origin @",
    "git push origin @{-1}",
    "git push origin refs/heads/main",
    "git push origin heads/main",
    "git push",
    "git push origin",
    "rtk git push origin feat:main",
    "nohup git push origin feat --force",
    "git status && git push origin feat:main",
    // What the shell expands before git sees it: wildcards (matching files
    // named main or -f), braces, variables, escapes, ~ and substitutions.
    ...SHELL_EXPANDED,
  ])("never allows %s in the repo-work pack", (command) => {
    // A command judged whole (some forms are) gets no rule's allow; one
    // judged by its words is denied.
    const outcome = decide(repoWork, command);
    expect(outcome).not.toBe("allow");
    if (classifyCommand(command).operation === "command.run")
      expect(outcome).toBe("deny");
  });

  test.each([
    "git push origin feat",
    "git push origin main-fix",
    "git push origin feat/main",
    "git push origin feat other",
    "rtk git push origin feat",
    "git push origin feat/x-1.2_y",
  ])("allows %s", (command) => {
    expect(decide(repoWork, command)).toBe("allow");
  });
});
