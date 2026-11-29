// The agents' own telemetry, as Claude Code and Codex send it: fixtures
// written from their documentation, moved to now, sent to the OTLP
// metrics and logs routes in protobuf or JSON.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import * as logs from "@/app/api/v1/otlp/v1/logs/route";
import * as metrics from "@/app/api/v1/otlp/v1/metrics/route";
import {
  logsProtobuf,
  metricsProtobuf,
} from "../../../../packages/sdk/tests/support/otlp-proto";

export type Body = Record<string, any>;
export type Protocol = "protobuf" | "json";

/** When the fixtures' times start. */
const FIXTURE_START = 1795000000000000000n;

/** A fixture, its times moved so that it starts `ago` ms before `now`. */
export function fixture(name: string, ago = 60_000, now = Date.now()): Body {
  const text = readFileSync(
    join(import.meta.dirname, "../fixtures/otlp", name),
    "utf8",
  );
  const shift = BigInt(now - ago) * 1_000_000n - FIXTURE_START;
  return JSON.parse(text, (key, value: unknown) =>
    key.endsWith("UnixNano") && typeof value === "string"
      ? String(BigInt(value) + shift)
      : value,
  ) as Body;
}

/** Every key-value list in a body, as a list of its pairs, by `edit`. */
export function editAttributes(
  body: Body,
  edit: (attributes: { key: string; value: Body }[]) => {
    key: string;
    value: Body;
  }[],
): Body {
  return JSON.parse(JSON.stringify(body), (key, value: unknown) =>
    key === "attributes" && Array.isArray(value) ? edit(value) : value,
  ) as Body;
}

/** The body's resource attributes, with `attributes` set over them. */
export function withResource(body: Body, attributes: Record<string, string>) {
  const copy = structuredClone(body);
  for (const each of copy.resourceMetrics ?? copy.resourceLogs) {
    each.resource.attributes = [
      ...each.resource.attributes.filter(
        (pair: { key: string }) => !(pair.key in attributes),
      ),
      ...Object.entries(attributes).map(([key, value]) => ({
        key,
        value: { stringValue: value },
      })),
    ];
  }
  return copy;
}

async function post(
  route: (request: NextRequest) => Promise<Response>,
  path: string,
  token: string | null,
  bytes: Uint8Array,
  contentType: string,
) {
  const response = await route(
    new NextRequest(`http://localhost/api/v1/otlp/v1/${path}`, {
      method: "POST",
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        "content-type": contentType,
      },
      body: bytes as Uint8Array<ArrayBuffer>,
    }),
  );
  const answer = new Uint8Array(await response.arrayBuffer());
  return {
    status: response.status,
    type: response.headers.get("content-type"),
    bytes: answer,
    json: () => JSON.parse(new TextDecoder().decode(answer)) as Body,
  };
}

const encoded = (
  body: Body,
  protocol: Protocol,
  proto: (b: Body) => Uint8Array,
) =>
  protocol === "protobuf"
    ? { bytes: proto(body), type: "application/x-protobuf" }
    : {
        bytes: new TextEncoder().encode(JSON.stringify(body)),
        type: "application/json",
      };

export function sendMetrics(
  token: string | null,
  body: Body,
  protocol: Protocol = "protobuf",
) {
  const { bytes, type } = encoded(body, protocol, metricsProtobuf);
  return post(metrics.POST, "metrics", token, bytes, type);
}

export function sendLogs(
  token: string | null,
  body: Body,
  protocol: Protocol = "protobuf",
) {
  const { bytes, type } = encoded(body, protocol, logsProtobuf);
  return post(logs.POST, "logs", token, bytes, type);
}

/** Claude Code's session id in the fixtures, and Codex's conversation id. */
export const CLAUDE_SESSION = "7f3c2a10-5b4e-4d6f-9a8b-1c2d3e4f5a6b";
export const CODEX_CONVERSATION = "0199f3a2-6b7c-7d8e-9f01-23456789abcd";
