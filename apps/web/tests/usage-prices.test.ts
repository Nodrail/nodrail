import type { LogRecordPoint } from "@nodrail/sdk";
import { describe, expect, test } from "vitest";
import { MODEL_PATTERN } from "@/contracts/v1/telemetry";
import { allowedLogs } from "@/server/modules/usage/allowlist";
import {
  estimateCost,
  pricedModels,
  PRICES_AS_OF,
} from "@/server/modules/usage/prices";

describe("list prices", () => {
  test("a Codex request costs its tokens at the model's rates, exactly", () => {
    // gpt-5.6-sol: $5 input, $0.50 cached input, $30 output per million.
    expect(
      estimateCost("gpt-5.6-sol", {
        input: "1000",
        cacheRead: "9000",
        output: "500",
      }),
    ).toBe("0.0245");
    expect(estimateCost("gpt-5.6-sol", { input: "1" })).toBe("0.000005");
    // Every rate has at most three places, so a token's cost is exact at
    // numeric(20,10)'s scale: a single cached token is never free.
    expect(estimateCost("gpt-6-luna", { cacheRead: "1" })).toBe("0.00000001");
  });

  test("a Claude request prices cache writes at the 1h write, the longest", () => {
    // claude-opus-4-6: $5 input, $10 1h write, $0.50 hit, $25 output.
    expect(
      estimateCost("claude-opus-4-6", {
        input: "100",
        cacheCreation: "2000",
        cacheRead: "30000",
        output: "800",
      }),
    ).toBe("0.0555");
  });

  test("an OpenAI request is priced at the tier it asked for", () => {
    const tokens = { input: "1000", output: "1000" };
    // gpt-6-sol: Standard $2/$10, Fast $4/$20, Flex $1/$5.
    expect(estimateCost("gpt-6-sol", tokens)).toBe("0.012");
    expect(estimateCost("gpt-6-sol", tokens, "default")).toBe("0.012");
    expect(estimateCost("gpt-6-sol", tokens, "priority")).toBe("0.024");
    expect(estimateCost("gpt-6-sol", tokens, "flex")).toBe("0.006");
    // A tier with no price read here, or a model a tier doesn't list.
    expect(estimateCost("gpt-6-sol", tokens, "auto")).toBeNull();
    expect(estimateCost("gpt-6.2-astra", tokens, "flex")).toBeNull();
    // Anthropic is priced at its standard rates only.
    expect(estimateCost("claude-opus-4-6", tokens, "priority")).toBeNull();
  });

  test("a Codex model the page prices is estimated at Standard and Fast", () => {
    const tokens = { input: "1000", cacheRead: "1000", output: "1000" };
    // gpt-5.3-codex: Standard $1.75/$0.175/$14, Fast $3.50/$0.35/$28.
    expect(estimateCost("gpt-5.3-codex", tokens)).toBe("0.015925");
    expect(estimateCost("gpt-5.3-codex", tokens, "priority")).toBe("0.03185");
    expect(estimateCost("gpt-5.3-codex", tokens, "flex")).toBeNull();
    // Variants the page doesn't price stay unpriced.
    expect(estimateCost("gpt-5.1-codex", tokens)).toBeNull();
  });

  test("Flex prices a cache write at its 12h write where it lists one", () => {
    // gpt-6.1-terra: Flex's 12h write, $1.25, is twice its 30m write;
    // Standard lists only a 30m write, also $1.25.
    const written = { cacheCreation: "1000000" };
    expect(estimateCost("gpt-6.1-terra", written, "flex")).toBe("1.25");
    expect(estimateCost("gpt-6.1-terra", written)).toBe("1.25");
    expect(estimateCost("gpt-6-luna", written, "flex")).toBe("0.125");
  });

  test("an OpenAI cache write costs the 12h write where one is listed", () => {
    // gpt-6.2-sol: $5 per million written for 12h.
    expect(estimateCost("gpt-6.2-sol", { cacheCreation: "1000" })).toBe(
      "0.005",
    );
    expect(
      estimateCost("gpt-6.2-sol", { cacheCreation: "1000" }, "priority"),
    ).toBe("0.01");
    // gpt-6-sol lists a 30m write only, $2.50: that one, a lower bound.
    expect(estimateCost("gpt-6-sol", { cacheCreation: "1000" })).toBe("0.0025");
    expect(
      estimateCost("gpt-6-sol", { cacheCreation: "1000" }, "priority"),
    ).toBe("0.005");
    // gpt-5.4-mini lists no write price: a request that wrote has none.
    expect(estimateCost("gpt-5.4-mini", { cacheCreation: "10" })).toBeNull();
    expect(estimateCost("gpt-5.4-mini", { cacheCreation: "0" })).toBe("0");
  });

  test("rates by prompt size: the tier the whole prompt falls in", () => {
    const at = (input: number) =>
      estimateCost("claude-haiku-5-5", { input: String(input) });
    expect(at(100_000)).toBe("0.01");
    expect(at(100_001)).toBe("0.0500005");
    // Models listed by context length are priced under 272K tokens only;
    // longer prompts have prices of their own that aren't read here.
    expect(estimateCost("gpt-5.5", { input: "271999" })).toBe("1.359995");
    expect(
      estimateCost("gpt-5.5", { input: "200000", cacheRead: "72000" }),
    ).toBeNull();
    expect(estimateCost("gpt-6-sol", { input: "271999" })).toBe("0.543998");
    expect(estimateCost("gpt-5.4", { input: "272000" })).toBeNull();
    // Others have one price, whatever the prompt.
    expect(
      estimateCost("gpt-6.2-astra", { input: "1", cacheRead: "271999" }),
    ).toBe("0.1088076");
  });

  test("an unknown model, or a rate the model has none for, is no estimate", () => {
    expect(estimateCost("gpt-unknown", { input: "10" })).toBeNull();
    expect(estimateCost(null, { input: "10" })).toBeNull();
    // A type it has no rate for, used not at all, doesn't matter.
    expect(estimateCost("gpt-5.6-sol", { cacheCreation: "0" })).toBe("0");
  });

  test("every priced id is one telemetry can carry", () => {
    expect(PRICES_AS_OF).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    for (const model of pricedModels())
      expect(MODEL_PATTERN.test(model)).toBe(true);
    expect(pricedModels()).toEqual(
      expect.arrayContaining(["gpt-5.6-sol", "gpt-6.2-sol", "claude-opus-5-5"]),
    );
  });
});

const codexEvent = (attributes: Record<string, string>): LogRecordPoint => ({
  time: "1764583200000000000",
  observed: "1764583200000000000",
  body: "codex.sse_event",
  eventName: "codex.sse_event",
  attributes: {
    "event.kind": "response.completed",
    "conversation.id": "019a7e2c-5b1f-7d40-9c11-3f6a2b8e0d01",
    ...attributes,
  },
});

const rowsOf = (record: LogRecordPoint) =>
  allowedLogs([{ resource: {}, records: [record] }])[0]!.rows;

describe("estimates at ingest", () => {
  test("a Codex response gets a cost row marked estimated, beside its tokens", () => {
    const rows = rowsOf(
      codexEvent({
        model: "gpt-5.6-sol",
        input_token_count: "10000",
        cached_token_count: "9000",
        output_token_count: "500",
      }),
    );
    expect(
      rows.map(({ tokenType, tokens, costUsd, costSource }) => ({
        tokenType,
        tokens,
        costUsd,
        costSource,
      })),
    ).toEqual([
      {
        tokenType: "input",
        tokens: "1000",
        costUsd: null,
        costSource: "reported",
      },
      {
        tokenType: "cacheRead",
        tokens: "9000",
        costUsd: null,
        costSource: "reported",
      },
      {
        tokenType: "output",
        tokens: "500",
        costUsd: null,
        costSource: "reported",
      },
      {
        tokenType: null,
        tokens: null,
        costUsd: "0.0245",
        costSource: "estimated",
      },
    ]);
    // One cost per request: its key is the one a reported cost would have.
    expect(new Set(rows.map((row) => row.pointKey)).size).toBe(4);
  });

  test("a model without a list price keeps tokens only: its cost is unknown, not zero", () => {
    const rows = rowsOf(
      codexEvent({
        model: "gpt-5.1-codex",
        input_token_count: "100",
        output_token_count: "10",
      }),
    );
    expect(rows.map((row) => row.tokenType)).toEqual(["input", "output"]);
    expect(rows.every((row) => row.costUsd === null)).toBe(true);
    // Its tokens say so, so a total can say part of it has no cost.
    expect(rows.map((row) => row.costSource)).toEqual(["unpriced", "unpriced"]);
  });

  test("cache writes are their own measure, apart from plain input", () => {
    const rows = rowsOf(
      codexEvent({
        model: "gpt-6.2-sol",
        input_token_count: "10000",
        cached_token_count: "6000",
        cache_write_token_count: "1000",
        output_token_count: "500",
      }),
    );
    expect(
      rows.map((row) => [row.tokenType, row.tokens ?? row.costUsd]),
    ).toEqual([
      ["input", "3000"],
      ["cacheRead", "6000"],
      ["cacheCreation", "1000"],
      ["output", "500"],
      // 3000 × $2 + 6000 × $0.10 + 1000 × $5 (12h) + 500 × $10, per million.
      [null, "0.0166"],
    ]);
    // More cached and written than the whole input: unreadable, rejected.
    expect(
      allowedLogs([
        {
          resource: {},
          records: [
            codexEvent({
              model: "gpt-6.2-sol",
              input_token_count: "100",
              cached_token_count: "90",
              cache_write_token_count: "20",
            }),
          ],
        },
      ])[0]!.rejected,
    ).toBe(1);
  });

  test("the tier a Codex request asked for sets its price", () => {
    const cost = (tier?: string) =>
      rowsOf(
        codexEvent({
          model: "gpt-6-sol",
          input_token_count: "1000",
          output_token_count: "1000",
          ...(tier === undefined ? {} : { service_tier: tier }),
        }),
      ).find((row) => row.tokenType === null)?.costUsd ?? null;
    expect(cost()).toBe("0.012");
    expect(cost("priority")).toBe("0.024");
    expect(cost("flex")).toBe("0.006");
    expect(cost("auto")).toBeNull();
  });

  test("a Claude Code request that reports its cost is never estimated", () => {
    const rows = rowsOf({
      ...codexEvent({}),
      body: "claude_code.api_request",
      eventName: "claude_code.api_request",
      attributes: {
        "session.id": "s-1",
        request_id: "req_1",
        model: "claude-opus-4-6",
        cost_usd: "0.5",
        input_tokens: "100",
        output_tokens: "10",
      },
    });
    expect(
      rows.filter((row) => row.tokenType === null).map((row) => row.costSource),
    ).toEqual(["reported"]);
    expect(rows.find((row) => row.tokenType === null)?.costUsd).toBe("0.5");
  });

  test("a Claude Code request without a cost gets one estimated", () => {
    const rows = rowsOf({
      ...codexEvent({}),
      body: "claude_code.api_request",
      eventName: "claude_code.api_request",
      attributes: {
        "session.id": "s-1",
        request_id: "req_2",
        model: "claude-opus-4-6",
        input_tokens: "100",
        output_tokens: "800",
        cache_read_tokens: "30000",
        cache_creation_tokens: "2000",
      },
    });
    expect(rows.find((row) => row.tokenType === null)).toMatchObject({
      costUsd: "0.0555",
      costSource: "estimated",
    });
  });
});
