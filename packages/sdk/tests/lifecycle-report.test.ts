// `nodrail job run` in a connected project sends each attempt's start and
// end through the hook's queue for its connection, in this process, with
// the host's credential; a project that decides locally sends nothing.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { stringify } from "yaml";
import { lifecycleItem, lifecycleReporter } from "../src/lifecycle-report";
import { CONTROL_PLANE_FEATURES } from "../src/protocol";

const env = {
  HOST_CREDENTIAL: "fixture-token",
  NODRAIL_URL: "http://127.0.0.1:9",
};
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** A project applied with its connection, as `nodrail apply` leaves it. */
function connection(decide: "cloud" | "local") {
  const root = mkdtempSync(join(tmpdir(), "nodrail-lifecycle-"));
  const home = join(root, "host");
  mkdirSync(join(root, ".nodrail"));
  const file = join(root, ".nodrail", "connect.json");
  const credential = { fromEnv: "HOST_CREDENTIAL" };
  const connect =
    decide === "cloud"
      ? {
          url: "http://127.0.0.1:9",
          decide,
          workspace: "fixture",
          environment: "dev",
          credential,
          enforce: "on",
        }
      : { decide, enforce: "watch" };
  const manifest = stringify({ connect });
  const policy = "4".repeat(64);
  const revision = "5".repeat(64);
  writeFileSync(join(root, "nodrail.yaml"), manifest);
  writeFileSync(
    join(root, "nodrail.lock.yaml"),
    stringify({
      manifest: { sha256: sha256(manifest) },
      effective: { sha256: policy },
      workspace: { sha256: revision },
    }),
  );
  writeFileSync(
    file,
    JSON.stringify(
      decide === "cloud"
        ? {
            ...connect,
            lock: "../nodrail.lock.yaml",
            workspace_revision: revision,
            policy_digest: policy,
          }
        : connect,
    ),
  );
  return { home, file };
}

const event = (type: "run.started" | "run.finished", attempt: number) =>
  type === "run.started"
    ? ({
        type,
        at: new Date().toISOString(),
        job: "fix",
        trigger: "manual",
        invocation: "0a1b2c3d",
        attempt,
        deadline: new Date(Date.now() + 60_000).toISOString(),
      } as const)
    : ({
        type,
        at: new Date().toISOString(),
        job: "fix",
        invocation: "0a1b2c3d",
        attempt,
        outcome: "failed",
        exit_code: 1,
      } as const);

describe("lifecycleReporter", () => {
  test("a project that decides locally sends nothing", async () => {
    const { home, file } = connection("local");
    expect(await lifecycleReporter({ file, home, env })).toBeNull();
  });

  test("each event goes, in order, with the host's credential, before settled resolves", async () => {
    const { home, file } = connection("cloud");
    const posted: { path: string; auth: string; body: unknown }[] = [];
    const fetcher = (async (url: string, init: RequestInit = {}) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/capabilities"))
        return Response.json({ features: [...CONTROL_PLANE_FEATURES] });
      posted.push({
        path,
        auth: (init.headers as Record<string, string>).authorization ?? "",
        body: JSON.parse(init.body as string),
      });
      return Response.json({ recorded: true });
    }) as unknown as typeof fetch;
    const reporter = (await lifecycleReporter({
      file,
      home,
      env,
      fetch: fetcher,
    }))!;
    const attempt = { runner: "local", trigger: "manual" } as const;
    for (const [type, n] of [
      ["run.started", 1],
      ["run.finished", 1],
      ["run.started", 2],
    ] as const)
      reporter.report(lifecycleItem("job:fix:x", event(type, n), attempt)!);
    await reporter.settled();
    expect(posted.map(({ path }) => path)).toEqual(
      Array(3).fill("/api/v1/runtime/runs/lifecycle"),
    );
    expect(posted[0]!.auth).toBe(`Bearer ${env.HOST_CREDENTIAL}`);
    expect(
      posted.map(
        ({ body }) =>
          (body as { lifecycle: { event: string; attempt: number } }).lifecycle,
      ),
    ).toMatchObject([
      { event: "started", attempt: 1 },
      { event: "finished", attempt: 1, outcome: "failed", exit_code: 1 },
      { event: "started", attempt: 2 },
    ]);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a queue that can't be written is said, never thrown into the job",
    async () => {
      const { home, file } = connection("cloud");
      const warned: string[] = [];
      const reporter = (await lifecycleReporter({
        file,
        home,
        env,
        fetch: (() => {
          throw new Error("network used");
        }) as unknown as typeof fetch,
        warn: (why) => warned.push(why),
      }))!;
      // Nothing may be written where the queues go.
      mkdirSync(home, { recursive: true });
      chmodSync(home, 0o500);
      try {
        expect(() =>
          reporter.report(
            lifecycleItem("job:fix:x", event("run.started", 1), {
              runner: "local",
              trigger: "manual",
            })!,
          ),
        ).not.toThrow();
        await expect(reporter.settled()).resolves.toBeUndefined();
      } finally {
        chmodSync(home, 0o700);
      }
      expect(warned.join("\n")).toMatch(/EACCES|permission/i);
    },
  );
});
