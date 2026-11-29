import type { LocalRunDto } from "@/contracts/v1/reporting";

/** A local run with one finished step, as the console's list reads it. */
export const localRun = (
  overrides: Partial<LocalRunDto> = {},
): LocalRunDto => ({
  id: "local-1",
  run: "f".repeat(32),
  project: "desk",
  projectBound: true,
  machine: "a".repeat(32),
  host: "claude-code",
  person: "Owner",
  mine: true,
  startedAt: "2026-11-20T10:00:00.000Z",
  lastAt: "2026-11-20T10:05:00.000Z",
  steps: [
    {
      step: "s1",
      agent: "dev",
      startedAt: "2026-11-20T10:00:00.000Z",
      finishedAt: "2026-11-20T10:05:00.000Z",
      verdict: "done",
      findings: 0,
      tokens: 1200,
      usd: 0.04,
      receipt: null,
      receiptState: null,
      receiptContract: null,
      exchanges: [],
    },
  ],
  actions: { allowed: 1, denied: 0, other: 0 },
  usage: null,
  stop: null,
  outcome: null,
  ...overrides,
});
