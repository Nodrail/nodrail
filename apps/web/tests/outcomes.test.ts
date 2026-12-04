import { describe, expect, test } from "vitest";
import {
  MAX_OUTCOME_BODY_BYTES,
  MAX_OUTCOMES_PER_SUBMISSION,
  prOutcomeInput,
  type PrOutcomeDto,
} from "@/contracts/v1/outcomes";

/** The CLI's `nodrail outcome submit`, which builds the bodies sent here. */
type OutcomeCommand = {
  MAX_SUBMISSION_BYTES: number;
  OUTCOMES_PER_SUBMISSION: number;
  submissions: <E extends object>(
    envelope: E,
    outcomes: Record<string, unknown>[],
  ) => (E & { outcomes: unknown[] })[];
};
const [loadOutcomeCommand] = Object.values(
  import.meta.glob<OutcomeCommand>(
    "../../../packages/cli/src/commands/outcome.ts",
  ),
);
import { outcomeStats, survived } from "@/lib/outcomes";

const pr = (overrides: Partial<PrOutcomeDto> = {}): PrOutcomeDto => {
  const facts = {
    reverted: false,
    churnedLines: 0 as number | null,
    linesAdded: 10,
    ...overrides,
  };
  return {
    repository: "acme/shop",
    prNumber: 1,
    headBranch: "feat",
    issueKey: null,
    mergedAt: "2026-11-01T00:00:00.000Z",
    mergedUnmodified: true,
    costUsd: "1",
    ...facts,
    survived: overrides.survived ?? survived(facts),
  };
};

describe("surviving", () => {
  test("not reverted, and at most half its added lines changed again once the window passed", () => {
    expect(survived({ reverted: false, churnedLines: 5, linesAdded: 10 })).toBe(
      true,
    );
    expect(survived({ reverted: false, churnedLines: 6, linesAdded: 10 })).toBe(
      false,
    );
    expect(survived({ reverted: true, churnedLines: 0, linesAdded: 10 })).toBe(
      false,
    );
    // Unknown while the window is open.
    expect(
      survived({ reverted: false, churnedLines: null, linesAdded: 10 }),
    ).toBe(false);
    // A PR that only removed lines has nothing to churn.
    expect(survived({ reverted: false, churnedLines: 0, linesAdded: 0 })).toBe(
      true,
    );
  });
});

describe("outcome stats", () => {
  test("rates, churn and cost per merged and per surviving PR", () => {
    expect(
      outcomeStats([
        pr({ costUsd: "1", churnedLines: 2 }),
        pr({ costUsd: "2", churnedLines: 8, mergedUnmodified: false }),
        pr({ costUsd: "0.5", reverted: true, churnedLines: null }),
        // Its window is open: counted as merged, not yet in the surviving cost.
        pr({ costUsd: "4", churnedLines: null }),
      ]),
    ).toEqual({
      merged: 4,
      mergedUnmodified: 3,
      reverted: 1,
      surviving: 1,
      churnRate: 0.5,
      costPerMergedUsd: "1.875",
      costPerSurvivingUsd: "3.5",
    });
  });

  test("costs are shared over measured PRs only; counts take every PR", () => {
    // A PR no measured usage worked on (written by hand, or by usage the
    // reader can't see) adds no cost, so it doesn't dilute the cost per PR.
    expect(
      outcomeStats([
        pr({ costUsd: "3", churnedLines: 2 }),
        pr({ costUsd: "1", reverted: true, churnedLines: null }),
        pr({ costUsd: null, churnedLines: 0 }),
        pr({ costUsd: null, churnedLines: 0 }),
      ]),
    ).toMatchObject({
      merged: 4,
      reverted: 1,
      surviving: 3,
      costPerMergedUsd: "2",
      costPerSurvivingUsd: "4",
    });
  });

  test("nothing measured, nothing survived or nothing at all: null, never zero", () => {
    expect(outcomeStats([])).toEqual({
      merged: 0,
      mergedUnmodified: 0,
      reverted: 0,
      surviving: 0,
      churnRate: null,
      costPerMergedUsd: null,
      costPerSurvivingUsd: null,
    });
    expect(outcomeStats([pr({ costUsd: null })])).toMatchObject({
      surviving: 1,
      costPerMergedUsd: null,
      costPerSurvivingUsd: null,
    });
    // The only survivor has no measured cost: nothing to share the cost over.
    expect(
      outcomeStats([pr({ reverted: true }), pr({ costUsd: null })]),
    ).toMatchObject({ surviving: 1, costPerSurvivingUsd: null });
    expect(
      outcomeStats([pr({ linesAdded: 0, churnedLines: 0 })]).churnRate,
    ).toBe(0);
  });
});

describe("the submission body", () => {
  const item = {
    pr_number: 1,
    head_branch: "feat/x",
    base_branch: "main",
    merge_sha: "a".repeat(40),
    merged_at: "2026-11-01T00:00:00Z",
    merged_unmodified: true,
    reverted: false,
    reverted_at: null,
    lines_added: 3,
    lines_removed: 1,
    churned_lines: null,
    observed_at: "2026-11-02T00:00:00Z",
  };
  const body = (outcomes: unknown[]) => ({
    workspace: "6d1c2f0a-1111-4111-8111-111111111111",
    environment: "production",
    repository_id: "1",
    repository: "acme/shop",
    outcomes,
  });

  test("defaults the churn window to 7 days", () => {
    const parsed = prOutcomeInput.parse(body([item]));
    expect(parsed.outcomes[0]!.churn_window_days).toBe(7);
  });

  test("refuses what can't be true, and anything but counts and states", () => {
    for (const bad of [
      { ...item, reverted_at: "2026-11-02T00:00:00Z" },
      { ...item, churned_lines: 4 },
      { ...item, observed_at: "2026-10-01T00:00:00Z" },
      { ...item, churn_window_days: 91 },
      { ...item, head_branch: "a\nb" },
      { ...item, lines_added: -1 },
      { ...item, title: "Fix the login" },
    ])
      expect(prOutcomeInput.safeParse(body([bad])).success).toBe(false);
    expect(prOutcomeInput.safeParse(body([item, item])).success).toBe(false);
  });

  test("every body the CLI builds is one this server takes, however long its branch names", async () => {
    const cli = await loadOutcomeCommand!();
    expect(cli.MAX_SUBMISSION_BYTES).toBe(MAX_OUTCOME_BODY_BYTES);
    expect(cli.OUTCOMES_PER_SUBMISSION).toBe(MAX_OUTCOMES_PER_SUBMISSION);
    for (const branch of ["b".repeat(200), "ü€".repeat(100), "main"]) {
      const outcomes = Array.from({ length: 250 }, (_, at) => ({
        ...item,
        pr_number: at + 1,
        head_branch: branch,
        base_branch: branch,
        merged_at: "2026-11-01T00:00:00.000+00:00",
        churn_window_days: 90,
      }));
      const bodies = cli.submissions(
        {
          workspace: "6d1c2f0a-1111-4111-8111-111111111111",
          environment: "production",
          repository_id: "1",
          repository: "acme/shop",
        },
        outcomes,
      );
      expect(bodies.flatMap((each) => each.outcomes)).toHaveLength(250);
      for (const each of bodies) {
        const text = JSON.stringify(each);
        expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(
          MAX_OUTCOME_BODY_BYTES,
        );
        expect(prOutcomeInput.safeParse(JSON.parse(text)).success).toBe(true);
      }
    }
  });
});
