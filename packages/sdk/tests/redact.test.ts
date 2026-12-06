// Redaction of text an agent wrote: real credentials go, prose stays.
import { describe, expect, test } from "vitest";
import { redact } from "../src/redact.ts";

describe("Basic credentials", () => {
  test.each([
    ["curl -H 'Authorization: Basic dXNlcjpwYXNz' x", "dXNlcjpwYXNz"],
    ["header Basic dXNlcjpwYXNzd29yZA== sent", "dXNlcjpwYXNzd29yZA=="],
    ["use Basic YWxhZGRpbjpvcGVuc2VzYW1l here", "YWxhZGRpbjpvcGVuc2VzYW1l"],
    ["Basic\tQWxhZGRpbjpvcGVu", "QWxhZGRpbjpvcGVu"],
  ])("are hidden: %s", (text, secret) => {
    const shown = redact(text);
    expect(shown).not.toContain(secret);
    expect(shown).toContain("[redacted]");
  });

  test.each([
    "The basic idea is fine.",
    "Basic Authentication is the scheme.",
    "BASIC rules apply",
    "basic dXNlcjpwYXNz",
    "Basic auth",
    "a basic test of the parser",
  ])("prose stays: %s", (text) => {
    expect(redact(text)).toBe(text);
  });

  test("an Authorization header hides any scheme's value", () => {
    expect(redact("Authorization: basic abc")).toBe(
      "Authorization: [redacted]",
    );
  });

  test("runs in linear time on a long run of Basic", () => {
    const text = `${"Basic ".repeat(20_000)}${"a".repeat(50_000)}`;
    const started = performance.now();
    redact(text);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
