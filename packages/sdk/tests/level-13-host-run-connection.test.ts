// Engine level 13: a remote connection the host itself reaches and signs in
// to (`sign_in: host`). What the host's file will hold is what was reviewed:
// no secret in it, and nothing the host would expand into another address.
import { describe, expect, test } from "vitest";
import { connectionsField } from "../src/connections.ts";
import { usesHostRunConnection } from "../src/level-13/index.ts";

const URL_ = "https://mcp.example.com/mcp";
const read = (fields: object) =>
  connectionsField.safeParse({
    docs: { operations: { search: {} }, ...fields },
  });
const refusal = (fields: object) => {
  const result = read(fields);
  expect(result.success, JSON.stringify(fields)).toBe(false);
  return JSON.stringify(result.error?.issues);
};

describe("a connection the host signs in to", () => {
  test("is a URL, with headers by variable or plain, and uses level 13", () => {
    const result = read({
      url: URL_,
      sign_in: "host",
      headers: { "X-Team": "support", "X-Key": { fromEnv: "DOCS_KEY" } },
    });
    expect(result.error?.issues).toBeUndefined();
    expect(usesHostRunConnection(result.data!.docs!)).toBe(true);
    expect(usesHostRunConnection(read({ url: URL_ }).data!.docs!)).toBe(false);
  });

  test("may be plain http on this machine only, and only here", () => {
    for (const url of [
      "http://localhost:8080/mcp",
      "http://127.0.0.1:8080/mcp",
      "http://[::1]:8080/mcp",
    ]) {
      expect(read({ url, sign_in: "host" }).success, url).toBe(true);
      expect(refusal({ url })).toContain("An https:// URL");
    }
    for (const url of [
      "http://mcp.example.com/mcp",
      "http://localhost.example.com/mcp",
      "http://127.0.0.1.example.com/mcp",
      "http://0.0.0.0/mcp",
      "ws://localhost/mcp",
    ])
      expect(refusal({ url, sign_in: "host" })).toContain("An https:// URL");
  });

  test.each([
    ["a local command", { command: "node" }, "only for a remote server"],
    ["a bearer", { url: URL_, bearer: { fromEnv: "T" } }, "the host signs in"],
    [
      "an Authorization header",
      { url: URL_, headers: { authorization: { fromEnv: "T" } } },
      "the host signs in",
    ],
    [
      "a Keychain secret, which the host can't read",
      { url: URL_, headers: { "X-Key": { fromKeychain: { service: "s" } } } },
      "fromEnv",
    ],
    [
      "a user and password",
      { url: "https://me:pw@mcp.example.com/mcp" },
      "An https:// URL",
    ],
    [
      "a secret in the URL",
      { url: "https://mcp.example.com/mcp?api_key=abc123" },
      "looks like a secret",
    ],
    [
      "a variable the host would expand in the URL",
      { url: "https://mcp.example.com/${PLACE}" },
      "expand",
    ],
    [
      "a variable the host would expand in a header",
      { url: URL_, headers: { "X-Team": "${HOME}" } },
      "expand",
    ],
    [
      "a header value with a token's shape",
      { url: URL_, headers: { "X-Team": `ghp_${"a".repeat(36)}` } },
      "looks like a secret",
    ],
    [
      "a plain value for a header named as a secret",
      { url: URL_, headers: { "X-Api-Key": "abc123" } },
      "looks like a secret",
    ],
    [
      "a header value over two lines",
      { url: URL_, headers: { "X-Team": "a\r\nX-Other: b" } },
      "one line",
    ],
  ])("never %s", (_, fields, message) => {
    expect(refusal({ ...fields, sign_in: "host" })).toContain(message);
  });

  test("names its one value, and never repeats the secret it refuses", () => {
    expect(refusal({ url: URL_, sign_in: "nodrail" })).toContain("host");
    expect(
      refusal({
        url: URL_,
        sign_in: "host",
        headers: { "X-Api-Key": "marker-7c1" },
      }),
    ).not.toContain("marker-7c1");
  });
});
