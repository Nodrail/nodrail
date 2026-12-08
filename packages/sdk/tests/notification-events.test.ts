import { expect, test } from "vitest";
import {
  EVENT_TYPES,
  compileEventNotification,
  eventData,
  eventShape,
  keysRead,
} from "../src/shapes/index";
import { JOB_RUNNERS } from "../src/project-manifest";

const compile = (
  note: Parameters<typeof compileEventNotification>[0],
  keys: string[] = [],
) => {
  const issues: string[] = [];
  const conditions = compileEventNotification(note, keys, ["n"], (code, at) =>
    issues.push(`${at.join(".")}: ${code}`),
  );
  return { conditions, issues };
};

const finished = {
  job: "fix-issue",
  trigger: "github",
  runner: "github-actions",
  attempt: 1,
  outcome: "failed",
  exit_code: 1,
  finished_at: "2026-12-08T10:00:00.000Z",
  run: "job:fix-issue:7",
  github_repository: "acme/app",
  keys: { issue: "ENG-7", team: "core" },
};

test("an event's data is the picked fields only, nested by path", () => {
  const note = {
    event: "job.attempt.finished" as const,
    where: { outcome: { in: ["failed", "timed_out"] } },
    fields: ["job", "outcome", "keys.issue", "started_at"],
  };
  const { conditions, issues } = compile(note, keysRead(note));
  expect(issues).toEqual([]);
  expect(eventData(note, conditions!, finished)).toEqual({
    job: "fix-issue",
    outcome: "failed",
    keys: { issue: "ENG-7" },
  });
  expect(
    eventData(note, conditions!, { ...finished, outcome: "succeeded" }),
  ).toBeNull();
  expect(eventData({ fields: [] }, [], finished)).toEqual({});
});

test("a path outside the event's facts, or a condition that can't hold, is refused", () => {
  const { conditions, issues } = compile({
    event: "gate.held",
    where: { gate: 3, agent: { min: 1 } },
    fields: ["keys", "brief"],
  });
  expect(conditions).toBeNull();
  expect(issues).toEqual([
    "n.fields.0: path",
    "n.fields.1: path",
    "n.where.gate: path-type",
    "n.where.agent: path-type",
  ]);
});

test("keys are only the declared ones the notification names", () => {
  expect(
    keysRead({ fields: ["keys.issue"], where: { "keys.team": "a" } }),
  ).toEqual(["issue", "team"]);
  expect(eventShape("run.stopped", []).properties.keys).toBeUndefined();
  expect(
    Object.keys(
      (
        eventShape("run.stopped", ["b", "a"]).properties.keys as {
          properties: object;
        }
      ).properties,
    ),
  ).toEqual(["a", "b"]);
});

test("every event has a run, and a job's runner is the manifest's", () => {
  for (const type of EVENT_TYPES)
    expect(eventShape(type, []).properties.run).toBeDefined();
  expect(
    eventShape("job.attempt.finished", []).properties.runner,
  ).toMatchObject({ values: [...JOB_RUNNERS] });
});

test("a field naming a prototype is never followed or written", () => {
  const facts = JSON.parse(
    '{"job":"fix-issue","__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted":"yes"}}}',
  ) as Parameters<typeof eventData>[2];
  const data = eventData(
    {
      fields: [
        "__proto__.polluted",
        "constructor.prototype.polluted",
        "keys.__proto__",
        "job",
      ],
    },
    [],
    facts,
  );
  expect(data).toEqual({ job: "fix-issue" });
  expect(Object.keys(data!)).toEqual(["job"]);
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  expect(Object.prototype).not.toHaveProperty("polluted");
});
