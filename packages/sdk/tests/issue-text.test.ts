// Schema errors name the rule and the fix: zod's defaults ("Too big:
// expected number to be <=200", "Invalid key in record", "Invalid input")
// say neither, so the common ones are put in words; a schema's own message
// stays as written.
import { expect, test } from "vitest";
import { z } from "zod";
import { compilePolicies } from "../src/yaml.ts";
import { compileContracts } from "../src/shapes/index.ts";
import { issueText } from "../src/issue-text.ts";
import { invalidField, jobsField } from "../src/project-manifest.ts";

const first = (schema: z.ZodType, value: unknown) => {
  const parsed = schema.safeParse(value);
  if (parsed.success) throw new Error("expected an issue");
  return issueText(parsed.error.issues[0]!);
};

test("bounds say the limit and which way to go", () => {
  expect(first(z.number().max(200), 201)).toBe("at most 200: make it smaller");
  expect(first(z.number().min(1), 0)).toBe("at least 1: make it larger");
  expect(first(z.array(z.string()).max(20), Array(21).fill("x"))).toBe(
    "at most 20 items: list fewer",
  );
  expect(first(z.string().max(3), "abcd")).toBe(
    "at most 3 characters: shorten it",
  );
  expect(first(z.number().lt(5), 5)).toBe("under 5: make it smaller");
});

test("an option, a record's key and a union say what is taken", () => {
  expect(first(z.enum(["failed", "timed_out"]), "refused")).toBe(
    'use one of "failed", "timed_out"',
  );
  expect(first(z.literal("revision"), "head")).toBe('use "revision"');
  expect(
    first(
      z.record(z.string().regex(/^[a-z]+$/, "Lowercase only"), z.number()),
      {
        Abc: 1,
      },
    ),
  ).toBe('"Abc" isn\'t a name this takes: Lowercase only; rename it');
  const scalar = z.union([z.string(), z.number()]);
  expect(
    first(z.union([scalar, z.array(scalar).max(2)]), ["a", "b", "c"]),
  ).toBe("at most 2 items: list fewer");
  // No branch nearer than another: zod's message stays.
  expect(first(z.union([z.string(), z.number()]), true)).toBe("Invalid input");
});

test("a schema's own message is kept", () => {
  expect(first(z.number().max(3, "At most 3 retries"), 4)).toBe(
    "At most 3 retries",
  );
});

test("the manifest and the rules file use it", () => {
  const parsed = jobsField.safeParse({
    j: {
      on: [{ manual: {} }],
      runs_on: "local",
      agent: "lead",
      host: "claude-code",
      brief: { template: "x", inputs: { Abc: { query: "q" } } },
      bogus: 1,
    },
  });
  expect(parsed.success).toBe(false);
  const issues = parsed.error!.issues;
  expect(invalidField(issues)).toBe(
    "The manifest's fields are not valid: j.brief.inputs.Abc: \"Abc\" isn't a name this takes: Lowercase letters, digits and _, starting with a letter; rename it",
  );
  expect(
    invalidField([
      { code: "unrecognized_keys", keys: ["bogus"], path: ["j"], message: "" },
    ]),
  ).toBe(
    "The manifest's fields are not valid: j.bogus: unknown key: remove it, or check the spelling against the docs",
  );
  const patterns = Array.from({ length: 51 }, (_, at) => `p${at}`);
  const compiled = compilePolicies([
    {
      name: "r.yaml",
      text: `- required_engine_version: 8
- rule: p
  command: { prefix: git push }
  condition:
    - { field: words, op: matches, value: ${JSON.stringify(patterns)} }
  effect: deny
`,
    },
  ]);
  expect(compiled.ok).toBe(false);
  expect(JSON.stringify(compiled)).toContain("at most 50 items: list fewer");
});

test("an unknown key says to remove it, in a rules file and in contracts", () => {
  expect(first(z.strictObject({ a: z.number() }), { a: 1, colour: 2 })).toBe(
    'unknown key "colour": remove it, or check the spelling against the docs',
  );
  expect(first(z.strictObject({}), { b: 1, c: 2 })).toBe(
    'unknown keys "b", "c": remove them, or check the spelling against the docs',
  );
  const rules = compilePolicies([
    {
      name: "r.yaml",
      text: `- rule: allow-status
  colour: red
  tool: shell
  operation: command.run
  resource: { kind: command, match: exact, value: git status }
  effect: allow
`,
    },
  ]);
  expect(rules.ok ? [] : rules.issues.map((issue) => issue.message)).toEqual([
    'rule: unknown key "colour": remove it, or check the spelling against the docs',
  ]);
  const contracts = compileContracts({ manifest: { colour: 1 } });
  expect(contracts.issues.map((issue) => issue.message)).toEqual([
    'unknown key "colour": remove it, or check the spelling against the docs',
  ]);
});
