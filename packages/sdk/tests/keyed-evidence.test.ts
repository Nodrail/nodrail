// Engine level 10: evidence about a key (`subject: key.<name>`), read by
// age (`max_age`) and by count (`count`), so "an approval for ENG-1 newer
// than 1h" and "two passing runs since the last change" are gates. Each
// deny names what produces the missing evidence.
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { toRunContext } from "../src/case-runs";
import {
  readEvidence,
  recordEvidence,
  type EvidenceEvent,
} from "../src/evidence";
import type { EvidenceNeed } from "../src/accountable-document";
import { evidencePins } from "../src/evidence-pins";
import { evidenceShortfall, localOnly } from "../src/run-evidence";
import { simulate } from "../src/simulator";
import { compilePolicies } from "../src/yaml";

const RULES = `- required_engine_version: 10
- contracts:
    keys:
      issue: { from: ["branch:([A-Z][A-Z0-9]+-\\\\d+)"] }
    shapes:
      approval:
        properties:
          approved: { type: boolean }
    evidence:
      approval:
        shape: approval
        producers: [{ class: runtime-observed }]
        subject: key.issue
- rule: Push
  command: { prefix: git push }
  effect: allow
- gate: Approved before a push
  id: approved
  command: { prefix: git push }
  requires:
    - evidence: approval
      authority: runtime-observed
      subject: key.issue
      max_age: 1h
      where: { approved: true }
  otherwise: deny
`;

const compile = (text: string) =>
  compilePolicies([{ name: "rules.yaml", text }]);
const issues = (text: string) => {
  const result = compile(text);
  return result.ok ? [] : result.issues.map((issue) => issue.message);
};
const documentOf = (text: string) => {
  const result = compile(text);
  if (!result.ok)
    throw new Error(result.issues.map((i) => i.message).join("\n"));
  return result.document;
};
const needOf = (document: object): EvidenceNeed =>
  (document as { gates: { evidence: EvidenceNeed[] }[] }).gates[0]!
    .evidence[0]!;

const NOW = new Date("2026-12-11T12:00:00Z");
const ago = (minutes: number) =>
  new Date(NOW.getTime() - minutes * 60_000).toISOString();

function event(
  need: EvidenceNeed,
  {
    value = "ENG-1",
    at = ago(5),
    approved = true,
    producer = "cli:evidence-run",
  } = {},
): EvidenceEvent {
  return {
    type: "evidence.recorded",
    event: crypto.randomUUID(),
    evidence: need.evidence,
    contract: need.contract,
    projection: "sha256:" + "0".repeat(64),
    producer: { class: "runtime-observed", id: producer },
    subject: { kind: "key", key: "issue", value },
    observed: { exit_code: 0, started_at: at, finished_at: at },
    validation: { state: "valid", issues: [] },
    value: { approved },
  };
}

const push = {
  agentId: "main",
  installationId: "local",
  toolKey: "shell",
  operationKey: "command.run",
  resourceKind: "command",
  resourceId: "git push",
  params: {},
};

function decide(events: EvidenceEvent[], keys: Record<string, string>) {
  return simulate({
    document: documentOf(RULES),
    descriptor: push,
    now: NOW,
    run: toRunContext([], undefined, { keys }),
    // A requirement about a key never reads the work's revision.
    subject: Object.assign(
      () => {
        throw new Error("read the revision");
      },
      { problem: () => null },
    ),
    evidence: { local: () => events, remote: () => null },
  });
}

describe("compiling evidence about a key", () => {
  test("carries the key subject, max_age and count into the gate", () => {
    const document = documentOf(
      RULES.replace("max_age: 1h", "max_age: 1h\n      count: 2"),
    );
    expect(needOf(document)).toMatchObject({
      evidence: "approval",
      subject: "key.issue",
      max_age: "1h",
      count: 2,
    });
    expect(localOnly(needOf(document))).toBe(true);
  });

  test("needs engine level 10 for a keyed evidence and for age or count", () => {
    const low = RULES.replace(
      "required_engine_version: 10",
      "required_engine_version: 9",
    );
    expect(issues(low)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Evidence about a key needs"),
        expect.stringContaining("Evidence by key, age or count needs"),
      ]),
    );
    const revision = `- required_engine_version: 9
- contracts:
    shapes: { run: { properties: { exit_code: { type: integer } } } }
    evidence:
      tests: { shape: run, producers: [{ class: runtime-observed }], subject: revision }
- gate: Tested
  command: { prefix: git push }
  requires:
    - { evidence: tests, authority: runtime-observed, subject: revision, count: 2 }
`;
    expect(issues(revision)).toEqual([
      expect.stringContaining("Evidence by key, age or count needs"),
    ]);
    expect(issues(revision.replace("version: 9", "version: 10"))).toEqual([]);
  });

  test("refuses a mismatched subject, an undeclared key and Cloud's authority", () => {
    expect(
      issues(
        RULES.replace(
          "      subject: key.issue\n      max_age",
          "      subject: revision\n      max_age",
        ),
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "approval is about key.issue; declare subject: revision on it, or require subject: key.issue",
        ),
      ]),
    );
    expect(issues(RULES.replaceAll("key.issue", "key.team"))).toEqual(
      expect.arrayContaining([expect.stringContaining("No key named team")]),
    );
    const verified = RULES.replace(
      "producers: [{ class: runtime-observed }]",
      "producers: [{ class: externally-verified, verifier: ci }]",
    ).replace("authority: runtime-observed", "authority: externally-verified");
    expect(issues(verified)).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "Evidence read by key, age or count is read from this machine's events",
        ),
      ]),
    );
  });

  test("never asks Cloud about evidence read by key, age or count", () => {
    expect(evidencePins(documentOf(RULES))).toBeUndefined();
  });

  test("refuses max_age and count on a receipt requirement", () => {
    const receipt = `- required_engine_version: 10
- gate: Reviewed
  command: { prefix: git push }
  requires:
    - { agent: reviewer, max_age: 1h }
`;
    expect(issues(receipt).join("\n")).toContain("max_age or count");
  });
});

describe("deciding on evidence about a key", () => {
  const need = needOf(documentOf(RULES));

  test("an approval for this run's issue, newer than max_age, opens the gate", () => {
    expect(decide([event(need)], { issue: "ENG-1" }).outcome).toBe("allow");
  });

  test("another issue's, a stale or a future-dated one doesn't; the deny names the producer", () => {
    for (const [events, words] of [
      [
        [event(need, { value: "ENG-2" })],
        "no approval for issue ENG-1 newer than 1h",
      ],
      [
        [event(need, { at: ago(61) })],
        "no approval for issue ENG-1 newer than 1h",
      ],
      [
        [
          event(need, {
            at: new Date(NOW.getTime() + 3_600_000).toISOString(),
          }),
        ],
        "no approval for issue ENG-1 newer than 1h",
      ],
      [[event(need, { approved: false })], "doesn't meet the where conditions"],
    ] as const) {
      const result = decide([...events], { issue: "ENG-1" });
      expect(result.outcome).toBe("deny");
      expect(result.explanation).toContain(words);
      expect(result.explanation).toContain(
        "run nodrail evidence run approval -- <its command>",
      );
    }
  });

  test("a run with no issue is refused, saying so", () => {
    const result = decide([event(need)], {});
    expect(result.outcome).toBe("deny");
    expect(result.explanation).toContain(
      "this run has no issue, so approval can't be read for one",
    );
  });

  test("the latest decides: a later refusal closes what an earlier approval opened", () => {
    const result = decide(
      [event(need, { at: ago(20) }), event(need, { approved: false })],
      { issue: "ENG-1" },
    );
    expect(result.outcome).toBe("deny");
  });
});

describe("count: this many passing results", () => {
  const need = { ...needOf(documentOf(RULES)), count: 2 };
  const reading = (events: EvidenceEvent[]) => ({
    subject: null,
    keys: { issue: "ENG-1" },
    now: NOW,
    evidence: { local: () => events, remote: () => null },
  });
  const where = { gate: "approved", index: 0 };

  test("each counted result passes on its own", () => {
    expect(
      evidenceShortfall(need, where, reading([event(need), event(need)])),
    ).toBeNull();
    expect(
      evidenceShortfall(
        need,
        where,
        reading([event(need, { approved: false, at: ago(9) }), event(need)]),
      ),
    ).toBe(
      "1 passing approval for issue ENG-1 in the last 1h; this gate needs 2; run nodrail evidence run approval -- <its command>",
    );
  });

  test("a check-pinned evidence names the check runner, never evidence run", () => {
    const pinned = {
      producers: [
        {
          class: "runtime-observed" as const,
          id: "runtime:check",
          verifier: null,
        },
      ],
    };
    const reason = evidenceShortfall(need, where, {
      ...reading([]),
      contract: pinned,
    });
    expect(reason).toBe(
      "no approval for issue ENG-1 newer than 1h; run check approval: call the MCP tool nodrail_run_check with name approval (a person enables it with nodrail mcp --allow-checks)",
    );
    expect(reason).not.toContain("evidence run");
  });

  test("a revision requirement with a count counts results about this revision", () => {
    const tests: EvidenceNeed = {
      evidence: "tests",
      contract: need.contract,
      where: [],
      authority: "runtime-observed",
      subject: "revision",
      count: 2,
    };
    const digest = "sha256:" + "d".repeat(64);
    const about = (d: string): EvidenceEvent => ({
      ...event(need),
      evidence: "tests",
      subject: { kind: "revision", digest: d },
      value: {},
    });
    const read = (events: EvidenceEvent[]) =>
      evidenceShortfall(tests, where, {
        subject: digest,
        now: NOW,
        evidence: { local: () => events, remote: () => null },
      });
    expect(read([about(digest), about(digest)])).toBeNull();
    // A result about an earlier revision doesn't count: the work changed since.
    expect(read([about("sha256:" + "e".repeat(64)), about(digest)])).toContain(
      "1 passing tests for this revision; this gate needs 2",
    );
  });
});

describe("an older reader of the evidence ledger", () => {
  // The evidence line as released readers parse it: revision subjects only.
  const released = z
    .object({
      type: z.literal("evidence.recorded"),
      event: z.string(),
      evidence: z.string(),
      subject: z
        .object({ kind: z.literal("revision"), digest: z.string() })
        .strict()
        .nullable(),
    })
    .passthrough();

  test("skips a line about a key and keeps reading the rest", () => {
    const need = needOf(documentOf(RULES));
    const ledger = mkdtempSync(join(tmpdir(), "nodrail-keyed-"));
    const keyed = event(need);
    const revision = {
      ...event(need),
      subject: {
        kind: "revision" as const,
        digest: "sha256:" + "d".repeat(64),
      },
    };
    recordEvidence(ledger, keyed);
    recordEvidence(ledger, revision);
    // This reader reads both.
    expect(readEvidence(ledger, "approval")).toHaveLength(2);
    // A released reader drops the line it can't parse, as readEvidence did
    // for any unreadable line, and so never counts it for a revision.
    const folder = join(ledger, "evidence");
    const [file] = readdirSync(folder).filter((name) =>
      name.endsWith(".jsonl"),
    );
    const lines = readFileSync(join(folder, file!), "utf8").trim().split("\n");
    const kept = lines.flatMap((line: string) => {
      const parsed = released.safeParse(JSON.parse(line));
      return parsed.success ? [parsed.data] : [];
    });
    expect(kept.map((e: { event: string }) => e.event)).toEqual([
      revision.event,
    ]);
  });
});
