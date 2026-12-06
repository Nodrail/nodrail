import { describe, expect, test } from "vitest";
import { keyRegexShape } from "../src/key-regex.ts";
import { keyRegexProblem } from "../src/keys.ts";

const branch = (source: string) =>
  keyRegexProblem(source, { groups: 1, what: "a branch: expression" });
const pattern = (source: string) =>
  keyRegexProblem(source, { what: "the pattern" });

let fresh = 0;

describe("the expressions keys take", () => {
  // Each refused for the reason that names what to change. The first ones
  // took tens of seconds on a short text with only nested quantifiers
  // ruled out; the probe's took a fifth of a second each.
  test.each([
    ["(?:a|a)*(x)", /group repeated with \*/],
    ["(\\w*\\w*\\w*\\w*x)", /more than 1 repeat with no bound/],
    ["(\\w*\\w*x)", /more than 1 repeat with no bound/],
    [`(${"\\w?".repeat(16)}xA)`, /too many ways/],
    ["(a+)+$", /group repeated with \+/],
    ["((a+)+)", /group repeated with \+/],
    ["(a|aa)+", /group repeated with \+/],
    ["(.*a){12}", /group repeated with \{…\}/],
    ["(?:a|b)?(x)", /optional group with \| inside/],
    ["(?:(?:a|b)c)?(x)", /optional group with \| inside/],
    ["(a)\\1", /backreference/],
    ["(?<n>a)\\k<n>", /backreference/],
    ["(?=a)(a)", /lookaround/],
    ["(?!a)(b)", /lookaround/],
    ["(?<=a)(b)", /lookaround/],
    ["(?<!a)(b)", /lookaround/],
    ["\\b+(a)", /isn't a regular expression|repeated/],
    ["(\\d{0,100}\\d{0,100}\\d{0,100})", /too many ways/],
    [
      "(\\w{0,16}\\w{0,16}\\w{0,16}\\w+\\w*x)",
      /more than 1 repeat|too many ways/,
    ],
    [`${"a?".repeat(30)}(${"a".repeat(30)})`, /too many ways/],
    ["(.*[a-z]+-x)", /too many ways/],
    ["([a-z]+[a-z0-9]+-x)", /more than 1 repeat|too many ways/],
    // An optional group is no boundary: what follows it can come next too.
    ["(\\w+(?:-)?\\w+-)", /more than 1 repeat|too many ways/],
    ["(\\w+(?:-)?\\w+)-", /more than 1 repeat|too many ways/],
    ["([a-z]+(?:-)??[a-z]+X)", /more than 1 repeat|too many ways/],
    ["([a-z]+(?:[0-9])?[a-z]+X)", /more than 1 repeat|too many ways/],
  ])("%s is refused", (source, reason) => {
    expect(branch(source) ?? pattern(source) ?? "").toMatch(reason);
  });

  test.each([
    "([A-Z][A-Z0-9]+-\\d+)",
    "(gh-\\d+)",
    "([A-Z]+(?:_v)?-\\d+)",
    "(?:feat|fix)/(\\w+)",
    "feat/([a-z]+)-",
    "^(?:feat|fix)/(\\d+)",
    "(?<ticket>[A-Z]{2,5}-\\d{1,6})",
    "^release/(v\\d+\\.\\d+)$",
    "([A-Z]+-\\d+)(?:-v\\d)?",
    "(\\p{Lu}{1,8}-\\d{1,6})",
    "([\\w.-]+)@",
    "(\\u{41}+-\\d)",
    "(.+)",
  ])("%s passes", (source) => {
    expect(branch(source)).toBeNull();
  });

  test("patterns, which capture nothing, pass the same grammar", () => {
    expect(pattern("[A-Z][A-Z0-9]+-\\d+")).toBeNull();
    expect(pattern("ENG-\\d{1,6}|OPS-\\d{1,6}")).toBeNull();
    expect(pattern("(?:a|a)*x")).toMatch(/group repeated/);
  });

  test("groups are counted, named ones included, non-capturing ones not", () => {
    expect(keyRegexShape("(a)(?:b)(?<c>c)[(]\\(")).toEqual({
      ok: true,
      groups: 2,
    });
  });

  // The worst each rule still lets through, compiled fresh (no warm-up, no
  // cache) and run once on the longest text a key reads, failing.
  test.each([
    ["one repeat that can match what follows", "(.*x)"],
    ["it with every way to spare", "(a?a?.*xZ)"],
    ["repeats that stop", "([A-Z][A-Z0-9]+-[0-9]+_\\d+\\.\\w+#)"],
    ["ranges", "(\\w{0,15}\\w{0,15}\\w{0,2}x)"],
    ["optional parts", `(${"\\w?".repeat(8)}x)`],
  ])("%s: a failing match on 200 characters takes under 5 ms", (_, source) => {
    expect(branch(source), source).toBeNull();
    for (const text of ["a".repeat(200), "A".repeat(200), "A1-".repeat(67)]) {
      // A source never compiled before: V8 caches compiled expressions.
      fresh += 1;
      const regex = new RegExp(`${source}|\\u{10FFFF}{${fresh}}`, "u");
      const started = performance.now();
      regex.exec(text);
      expect(
        performance.now() - started,
        `${source} on ${text.slice(0, 6)}…`,
      ).toBeLessThan(5);
    }
  });
});
