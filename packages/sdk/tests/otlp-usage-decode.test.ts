// Reading the agents' own telemetry: Claude Code's and Codex's metric and
// log exports, in protobuf and JSON, read the same way. The fixtures are
// written from the hosts' documentation (apps/web/tests/fixtures/otlp).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { decodeLogs } from "../src/otlp-logs-decode.ts";
import { decodeMetrics, doubleOf } from "../src/otlp-metrics-decode.ts";
import { sessionRef } from "../src/session-ref.ts";
import { logsProtobuf, metricsProtobuf } from "./support/otlp-proto.ts";

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(
      join(import.meta.dirname, "../../../apps/web/tests/fixtures/otlp", name),
      "utf8",
    ),
  ) as Record<string, any>;

const json = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));

describe("decodeMetrics", () => {
  test.each([
    ["claude-code-metrics-delta.json", "delta"],
    ["claude-code-metrics-cumulative-1.json", "cumulative"],
  ] as const)("%s reads the same in JSON and protobuf", (name, temporality) => {
    const body = fixture(name);
    const fromJson = decodeMetrics(json(body), "application/json");
    const fromProto = decodeMetrics(
      metricsProtobuf(body),
      "application/x-protobuf",
    );
    expect(fromProto).toEqual(fromJson);
    const [{ resource, points }] = fromJson as [any];
    expect(resource["service.name"]).toBe("claude-code");
    const cost = points.filter(
      (point: any) => point.name === "claude_code.cost.usage",
    );
    expect(cost).toHaveLength(2);
    expect(cost[0]).toMatchObject({
      kind: "sum",
      temporality,
      start: "1795000000000000000",
      time: "1795000060000000000",
      value: 0.0425,
    });
    expect(cost[0].attributes).toMatchObject({
      model: "claude-opus-4-5",
      query_source: "main",
    });
    const tokens = points.filter(
      (point: any) => point.name === "claude_code.token.usage",
    );
    expect(tokens.map((point: any) => point.attributes.type)).toEqual([
      "input",
      "output",
      "cacheRead",
      "cacheCreation",
    ]);
  });

  test("int values, gauges, numeric temporality and missing values", () => {
    const body = {
      resourceMetrics: [
        {
          scopeMetrics: [
            {
              metrics: [
                {
                  name: "g",
                  gauge: {
                    dataPoints: [
                      {
                        asInt: "-3",
                        timeUnixNano: "5",
                        attributes: [
                          { key: "d", value: { doubleValue: "0.5" } },
                          { key: "x", value: { doubleValue: "nope" } },
                        ],
                      },
                    ],
                  },
                },
                {
                  name: "s",
                  sum: {
                    aggregationTemporality: 1,
                    dataPoints: [{ startTimeUnixNano: 1, timeUnixNano: 2 }],
                  },
                },
                {
                  name: "h",
                  histogram: { dataPoints: [{}] },
                },
                {
                  name: "u",
                  sum: { aggregationTemporality: 0, dataPoints: [{}] },
                },
              ],
            },
          ],
        },
      ],
    };
    const [read] = decodeMetrics(json(body), "application/json");
    expect(read!.resource).toEqual({});
    expect(read!.points).toEqual([
      {
        name: "g",
        kind: "gauge",
        temporality: "unspecified",
        start: "0",
        time: "5",
        value: -3,
        attributes: { d: "0.5" },
      },
      {
        name: "s",
        kind: "sum",
        temporality: "delta",
        start: "1",
        time: "2",
        value: null,
        attributes: {},
      },
      {
        name: "u",
        kind: "sum",
        temporality: "unspecified",
        start: "0",
        time: "0",
        value: null,
        attributes: {},
      },
    ]);
    const proto = decodeMetrics(
      metricsProtobuf(body),
      "application/x-protobuf",
    );
    expect(proto[0]!.points[0]!.attributes).toEqual({ d: "0.5" });
    expect(proto[0]!.points.map((point) => point.value)).toEqual([
      -3,
      null,
      null,
    ]);
  });

  test("anything that isn't a metrics export throws", () => {
    for (const [body, type] of [
      [json({ resourceSpans: [] }), "application/json"],
      [new TextEncoder().encode("{"), "application/json"],
      [Uint8Array.from([0x0a, 0x05, 0x01]), "application/x-protobuf"],
      [json({ resourceMetrics: [] }), "text/plain"],
    ] as const)
      expect(() => decodeMetrics(body, type)).toThrow(
        "not an OTLP metrics export",
      );
  });

  test("a double's bits read back as the double", () => {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, 0.1 + 0.2);
    expect(doubleOf(view.getBigUint64(0))).toBe(0.1 + 0.2);
  });
});

describe("decodeLogs", () => {
  test.each(["claude-code-logs.json", "codex-logs.json"])(
    "%s reads the same in JSON and protobuf",
    (name) => {
      const body = fixture(name);
      const fromJson = decodeLogs(json(body), "application/json");
      expect(decodeLogs(logsProtobuf(body), "application/x-protobuf")).toEqual(
        fromJson,
      );
      expect(fromJson[0]!.records.length).toBeGreaterThan(2);
    },
  );

  test("Claude Code's api_request: body, times and double attributes", () => {
    const [{ records }] = decodeLogs(
      json(fixture("claude-code-logs.json")),
      "application/json",
    ) as [any];
    const request = records[1];
    expect(request).toMatchObject({
      time: "1795000002000000000",
      observed: "1795000002001000000",
      body: "claude_code.api_request",
      eventName: null,
    });
    expect(request.attributes).toMatchObject({
      "event.name": "api_request",
      cost_usd: "0.0425",
      input_tokens: "1200",
      request_id: "req_011CabcMainRequest",
    });
  });

  test("event names, a body that isn't text, and broken bodies", () => {
    const body = {
      resourceLogs: [
        {
          scopeLogs: [
            {
              logRecords: [
                {
                  eventName: "codex.sse_event",
                  body: { intValue: "4" },
                  attributes: [{ key: "n", value: { intValue: "2" } }],
                },
              ],
            },
          ],
        },
      ],
    };
    const expected = [
      {
        resource: {},
        records: [
          {
            time: "0",
            observed: "0",
            body: null,
            eventName: "codex.sse_event",
            attributes: { n: "2" },
          },
        ],
      },
    ];
    expect(decodeLogs(json(body), "application/json")).toEqual(expected);
    expect(decodeLogs(logsProtobuf(body), "application/x-protobuf")).toEqual(
      expected,
    );
    expect(() => decodeLogs(json({}), "application/json")).toThrow(
      "not an OTLP logs export",
    );
    expect(() => decodeLogs(json({ resourceLogs: [] }), "text/csv")).toThrow(
      "not an OTLP logs export",
    );
    expect(() =>
      decodeLogs(Uint8Array.from([0x0f]), "application/x-protobuf"),
    ).toThrow("not an OTLP logs export");
  });
});

describe("sessionRef", () => {
  test("32 hex characters of the id's SHA-256", () => {
    expect(sessionRef("abc")).toBe("ba7816bf8f01cfea414140de5dae2223");
  });
});
