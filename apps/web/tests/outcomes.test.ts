import { describe, expect, test } from "vitest";
import { prOutcomeInput, type PrOutcomeDto } from "@/contracts/v1/outcomes";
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
    expect(
      outcomeStats([pr({ reverted: true }), pr({ costUsd: null })]),
    ).toMatchObject({ surviving: 1, costPerSurvivingUsd: "1" });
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
});
