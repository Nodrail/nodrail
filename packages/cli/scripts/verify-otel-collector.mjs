// Runs examples/otel-collector/strip-identity.yaml in the real collector
// (otelcol-contrib, in Docker) and checks what reaches a stand-in Nodrail:
// Claude Code- and Codex-shaped telemetry carrying an email and account
// ids arrives without them, and with what Nodrail reads. Needs Docker;
// not part of `pnpm verify`.
//
//   pnpm --filter @nodrail/cli verify:otel-collector
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const IMAGE = "otel/opentelemetry-collector-contrib:0.167.0";
const NAME = "nodrail-otel-collector-check";
const folder = join(
  resolve(dirname(fileURLToPath(import.meta.url)), ".."),
  "examples/otel-collector",
);

const IDENTITY = {
  "user.email": "person@example.test",
  "user.id": "device-123",
  "user.account_uuid": "account-uuid-1",
  "user.account_id": "account-2",
  "organization.id": "organization-3",
  "terminal.type": "terminal-4",
};
const attributes = (values) =>
  Object.entries(values).map(([key, value]) => ({
    key,
    value: { stringValue: value },
  }));
const now = `${Date.now()}000000`;
const metrics = {
  resourceMetrics: [
    {
      resource: {
        attributes: attributes({
          "service.name": "claude-code",
          "nodrail.project.id": "project-1",
          "host.name": "laptop-5",
        }),
      },
      scopeMetrics: [
        {
          metrics: [
            {
              name: "claude_code.cost.usage",
              sum: {
                aggregationTemporality: 1,
                isMonotonic: true,
                dataPoints: [
                  {
                    asDouble: 0.25,
                    startTimeUnixNano: now,
                    timeUnixNano: now,
                    attributes: attributes({
                      ...IDENTITY,
                      "session.id": "session-9",
                      model: "model-a",
                    }),
                  },
                ],
              },
            },
          ],
        },
      ],
    },
  ],
};
const logs = {
  resourceLogs: [
    {
      resource: {
        attributes: attributes({
          "service.name": "codex",
          "user.email": IDENTITY["user.email"],
        }),
      },
      scopeLogs: [
        {
          logRecords: [
            {
              timeUnixNano: now,
              body: { stringValue: "codex.sse_event" },
              attributes: attributes({
                ...IDENTITY,
                "conversation.id": "conversation-7",
                "event.kind": "response.completed",
              }),
            },
          ],
        },
      ],
    },
  ],
};
const expected = {
  "/api/v1/otlp/v1/metrics": [
    "session-9",
    "claude_code.cost.usage",
    "project-1",
    "model-a",
  ],
  "/api/v1/otlp/v1/logs": ["conversation-7", "codex.sse_event"],
};
const leaks = [...Object.values(IDENTITY), "user.email", "laptop-5"];

const received = [];
const nodrail = createServer((request, response) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    const raw = Buffer.concat(chunks);
    received.push({
      path: request.url,
      authorization: request.headers.authorization,
      text: (request.headers["content-encoding"] === "gzip"
        ? gunzipSync(raw)
        : raw
      ).toString("latin1"),
    });
    response.writeHead(200, { "content-type": "application/x-protobuf" });
    response.end();
  });
});
await new Promise((ready) => nodrail.listen(0, "0.0.0.0", ready));
const port = nodrail.address().port;

const docker = (...args) =>
  execFileSync("docker", args, { encoding: "utf8", stdio: "pipe" });
const problems = [];
try {
  docker(
    "run",
    "--detach",
    "--rm",
    "--name",
    NAME,
    "--publish",
    "127.0.0.1:4318:4318",
    "--add-host",
    "host.docker.internal:host-gateway",
    "--env",
    `NODRAIL_URL=http://host.docker.internal:${port}`,
    "--env",
    "NODRAIL_TOKEN=ndp_check",
    "--volume",
    `${folder}:/config:ro`,
    IMAGE,
    "--config",
    "/config/strip-identity.yaml",
    // Inside the container, listen where Docker forwards the port.
    "--config",
    "yaml:receivers::otlp::protocols::http::endpoint: 0.0.0.0:4318",
  );
  const send = async (path, body) => {
    for (let tries = 0; tries < 40; tries++) {
      try {
        const answer = await fetch(`http://127.0.0.1:4318${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        if (answer.ok) return;
      } catch {
        // Not listening yet.
      }
      await new Promise((wait) => setTimeout(wait, 250));
    }
    problems.push(`the collector never took ${path}`);
  };
  await send("/v1/metrics", metrics);
  await send("/v1/logs", logs);
  const deadline = Date.now() + 15_000;
  while (received.length < 2 && Date.now() < deadline)
    await new Promise((wait) => setTimeout(wait, 250));
  const log = docker("logs", NAME);
  if (/\t(warn|error)\t/.test(log))
    problems.push(`the collector warned:\n${log}`);
} finally {
  try {
    docker("stop", NAME);
  } catch {
    // Already gone.
  }
  nodrail.close();
}

for (const [path, wanted] of Object.entries(expected)) {
  const sent = received.find((each) => each.path === path);
  if (!sent) {
    problems.push(`nothing reached ${path}`);
    continue;
  }
  if (sent.authorization !== "Bearer ndp_check")
    problems.push(`${path} came without the token`);
  for (const leak of leaks)
    if (sent.text.includes(leak)) problems.push(`${path} still has ${leak}`);
  for (const kept of wanted)
    if (!sent.text.includes(kept)) problems.push(`${path} lost ${kept}`);
}
if (problems.length > 0) {
  console.error(`Collector check failed:\n${problems.join("\n")}`);
  process.exitCode = 1;
} else
  console.log(
    `Collector check passed: ${IMAGE} strips the identity and keeps what Nodrail reads.`,
  );
