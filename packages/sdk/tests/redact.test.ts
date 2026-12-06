// Redaction of text an agent wrote: real credentials go, prose stays.
import { describe, expect, test } from "vitest";
import { redact } from "../src/redact.ts";

describe("Basic credentials", () => {
  test.each([
    ["curl -H 'Authorization: Basic dXNlcjpwYXNz' x", "dXNlcjpwYXNz"],
    ["header Basic dXNlcjpwYXNzd29yZA== sent", "dXNlcjpwYXNzd29yZA=="],
    ["use Basic YWxhZGRpbjpvcGVuc2VzYW1l here", "YWxhZGRpbjpvcGVuc2VzYW1l"],
    ["Basic\tQWxhZGRpbjpvcGVu", "QWxhZGRpbjpvcGVu"],
    // The scheme in any case, and a short or letters-only credential.
    ["basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
    ["BASIC dXNlcjpwYXNz", "dXNlcjpwYXNz"],
    ["Basic YTpi", "YTpi"],
    ["Basic YWJjZDplZmdo", "YWJjZDplZmdo"],
  ])("are hidden: %s", (text, secret) => {
    const shown = redact(text);
    expect(shown).not.toContain(secret);
    expect(shown).toContain("[redacted]");
  });

  test.each([
    "The basic idea is fine.",
    "Basic Authentication is the scheme.",
    "BASIC rules apply",
    "Basic auth",
    "Basic TypeScript",
    "basic Authentication",
    "the basic dXNlcg== value",
    "a basic test of the parser",
  ])("prose stays: %s", (text) => {
    expect(redact(text)).toBe(text);
  });

  test("an Authorization header hides any scheme's value", () => {
    expect(redact("Authorization: basic abc")).toBe(
      "Authorization: [redacted]",
    );
  });

  test.each([
    `${"Basic ".repeat(20_000)}${"a".repeat(50_000)}`,
    `${"basic YTpi".repeat(20_000)}`,
    `Basic ${"A".repeat(16_000)}===`,
  ])("runs in linear time on a long run of Basic", (text) => {
    const started = performance.now();
    redact(text);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
