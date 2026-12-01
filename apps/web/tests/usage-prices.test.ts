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
    // gpt-5.6-sol: $4 input, $0.40 cached input, $20 output per million.
    expect(
      estimateCost("gpt-5.6-sol", {
        input: "1000",
        cacheRead: "9000",
        output: "500",
      }),
    ).toBe("0.0176");
    expect(estimateCost("gpt-5.6-sol", { input: "1" })).toBe("0.000004");
    // Every rate has at most three places, so a token's cost is exact at
    // numeric(20,10)'s scale: a single cached token is never free.
    expect(estimateCost("gpt-6-luna", { cacheRead: "1" })).toBe("0.00000001");
  });

  test("a Claude request prices cache writes too", () => {
    // claude-opus-4-6: $5 input, $6.25 cache write, $0.50 hit, $25 output.
    expect(
      estimateCost("claude-opus-4-6", {
        input: "100",
        cacheCreation: "2000",
        cacheRead: "30000",
        output: "800",
      }),
    ).toBe("0.048");
  });

  test("rates by prompt size: the tier the whole prompt falls in", () => {
    const at = (input: number) =>
      estimateCost("claude-haiku-5-5", { input: String(input) });
    expect(at(100_000)).toBe("0.01");
    expect(at(100_001)).toBe("0.0500005");
    // gpt-5.5 is priced only under 272K tokens of prompt.
    expect(estimateCost("gpt-5.5", { input: "271999" })).toBe("1.359995");
    expect(
      estimateCost("gpt-5.5", { input: "200000", cacheRead: "72000" }),
    ).toBeNull();
  });

  test("an unknown model, or a rate the model has none for, is no estimate", () => {
    expect(estimateCost("gpt-unknown", { input: "10" })).toBeNull();
    expect(estimateCost(null, { input: "10" })).toBeNull();
    // OpenAI's telemetry reports no cache writes, and its prices name none.
    expect(estimateCost("gpt-5.6-sol", { cacheCreation: "10" })).toBeNull();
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
        costUsd: "0.0176",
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
      costUsd: "0.048",
      costSource: "estimated",
    });
  });
});
