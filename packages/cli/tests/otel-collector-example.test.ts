// The copy-paste OpenTelemetry Collector config that strips identity from
// Claude Code's and Codex's telemetry: every signal Nodrail reads passes
// through the stripping, on the resource and on each point and event, and
// only this machine can send to it. scripts/verify-otel-collector.mjs runs
// it in the real collector (Docker).
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { describe, expect, test } from "vitest";

const config = parse(
  readFileSync(
    new URL("../examples/otel-collector/strip-identity.yaml", import.meta.url),
    "utf8",
  ),
) as Record<string, any>;
const strip = config.processors["transform/strip-identity"];

describe("examples/otel-collector/strip-identity.yaml", () => {
  test("listens on this machine only", () => {
    expect(config.receivers.otlp.protocols.http.endpoint).toBe(
      "127.0.0.1:4318",
    );
  });

  test("metrics and logs both pass through the stripping", () => {
    for (const signal of ["metrics", "logs"])
      expect(config.service.pipelines[signal].processors).toContain(
        "transform/strip-identity",
      );
  });

  test("each context drops the user's attributes and the organization", () => {
    const contexts = [...strip.metric_statements, ...strip.log_statements] as {
      context: string;
      statements: string[];
    }[];
    expect(contexts.map((each) => each.context).sort()).toEqual([
      "datapoint",
      "log",
      "resource",
      "resource",
    ]);
    for (const { statements } of contexts) {
      const text = statements.join("\n");
      expect(text).toContain('"^(user|enduser)\\\\."');
      expect(text).toContain('"organization.id"');
    }
  });

  test("sends to Nodrail with a token from the environment, never written", () => {
    const exporter = config.exporters["otlp_http/nodrail"];
    expect(exporter.endpoint).toBe("${env:NODRAIL_URL}/api/v1/otlp");
    expect(exporter.headers.Authorization).toBe("Bearer ${env:NODRAIL_TOKEN}");
  });
});
