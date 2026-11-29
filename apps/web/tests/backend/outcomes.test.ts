// PR outcomes (M3): a CI job's counts about merged pull requests, sent
// with its GitHub Actions OIDC token (a local test issuer here, never a
// real GitHub token) from a verifier an admin let send them. Each PR is
// kept once, a newer observation replaces it, and its cost is the measured
// usage of the run that worked on its branch, up to the merge. Insights put
// merge, revert and churn rates next to cost per merged and per surviving
// PR, by agent, person, project and model.
import { randomBytes, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { beforeAll, describe, expect, test } from "vitest";
import * as outcomesRoute from "@/app/api/v1/outcomes/route";
import { GET as insightsRoute } from "@/app/api/v1/insights/outcomes/route";
import { PATCH as verifierRoute } from "@/app/api/v1/verifiers/[id]/route";
import {
  MAX_OUTCOME_BODY_BYTES,
  type PrOutcomeItem,
} from "@/contracts/v1/outcomes";
import { withWorkspace } from "@/server/db/context";
import { createApiToken } from "@/server/modules/api-tokens";
import { applyRetention } from "@/server/maintenance/retention";
import { EvidenceError } from "@/server/modules/evidence/errors";
import {
  createVerifier,
  listVerifiers,
  revokeVerifier,
  updateVerifier,
} from "@/server/modules/evidence/verifiers";
import { OutcomeError } from "@/server/modules/outcomes/errors";
import {
  ingestOutcomes,
  outcomeRunKey,
} from "@/server/modules/outcomes/ingest";
import { listOutcomes, outcomeInsights } from "@/server/modules/outcomes/reads";
import { listLocalRuns } from "@/server/modules/reporting/list";
import { getRunSummary, listRuns } from "@/server/modules/runs";
import { runRefOf } from "@/server/modules/usage/sessions";
import { toWire } from "@/server/public-api/wire";
import { PrOutcomes9999990000000 } from "@/server/db/migrations/9999990000000-PrOutcomes";
import {
  actionsClaims,
  ciPost,
  forger,
  jwt,
  now,
  REPOSITORY,
  REPOSITORY_ID,
  refusesUnsigned,
  useIssuer,
  WORKFLOW,
} from "./oidc-issuer";
import { MACHINE, reportingToken, send, span } from "./reporting-world";
import {
  addMember,
  admin,
  createAgent,
  createWorkspace,
  readerToken,
  useDatabase,
  type Person,
  type TestAgent,
  type TestWorkspace,
} from "./world";
import {
  backendTestDatabase,
  revertMigrationsThrough,
  withMigrationScratch,
} from "../support/local-stack";

useDatabase();
const issuer = useIssuer();

const DAY = 86_400_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const hex = (bytes: number) => randomBytes(bytes).toString("hex");

/** One merged PR as the job computed it; settled and survived unless said. */
const pr = (
  number: number,
  overrides: Partial<PrOutcomeItem> = {},
): PrOutcomeItem => ({
  pr_number: number,
  head_branch: `feat-${number}`,
  base_branch: "main",
  merge_sha: hex(20),
  merged_at: ago(10 * DAY),
  merged_unmodified: true,
  reverted: false,
  reverted_at: null,
  lines_added: 100,
  lines_removed: 4,
  churn_window_days: 7,
  churned_lines: 10,
  observed_at: ago(1000),
  ...overrides,
});

const bodyFor = (
  w: TestWorkspace,
  outcomes: PrOutcomeItem[],
  overrides: Record<string, unknown> = {},
) => ({
  workspace: w.id,
  environment: "development",
  repository_id: REPOSITORY_ID,
  repository: REPOSITORY,
  outcomes,
  ...overrides,
});

const submit = (
  w: TestWorkspace,
  outcomes: PrOutcomeItem[],
  claims: Record<string, unknown> = {},
  body: Record<string, unknown> = {},
) =>
  ingestOutcomes(
    jwt(actionsClaims(w.id, claims)),
    bodyFor(w, outcomes, body),
    issuer.keys,
  );

/** The refusal's code, or "stored". */
async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
    return "stored";
  } catch (error) {
    if (error instanceof OutcomeError || error instanceof EvidenceError)
      return error.code;
    throw error;
  }
}

/** A workspace with a verifier for the outcomes workflow, accepting them unless said. */
async function trusted(accepts = true, refs = ["refs/heads/main"]) {
  const w = await createWorkspace();
  const verifier = await withWorkspace(w.owner, w.id, (context) =>
    createVerifier(context, {
      name: "github-actions",
      repository_id: REPOSITORY_ID,
      repository: REPOSITORY,
      job_workflow_ref: WORKFLOW,
      allowed_refs: refs,
      environments: ["development"],
    }),
  );
  if (accepts)
    await withWorkspace(w.owner, w.id, (context) =>
      updateVerifier(context, verifier.id, { accepts_outcomes: true }),
    );
  return { w, verifier };
}

type Row = Record<string, any>;
const stored = (w: TestWorkspace): Promise<Row[]> =>
  admin.query(
    "SELECT * FROM nodrail.pr_outcomes WHERE workspace_id = $1 ORDER BY pr_number",
    [w.id],
  );

describe("ingestion", () => {
  test("keeps each PR with the run key runKey() gives its branch, and its hash", async () => {
    const { w, verifier } = await trusted();
    const answer = await submit(w, [
      pr(1),
      pr(2, { head_branch: "fix/login", churned_lines: null }),
    ]);
    expect(answer).toEqual({ stored: 2, ignored: 0 });
    const rows = await stored(w);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      environment_id: w.environmentId,
      verifier_id: verifier.id,
      repository_id: REPOSITORY_ID,
      repository: REPOSITORY,
      pr_number: 1,
      head_branch: "feat-1",
      base_branch: "main",
      merged_unmodified: true,
      reverted: false,
      reverted_at: null,
      lines_added: 100,
      lines_removed: 4,
      churn_window_days: 7,
      churned_lines: 10,
      run_key: "github.com/acme/ci/feat-1",
      run_ref: runRefOf("github.com/acme/ci/feat-1"),
    });
    expect(rows[1]).toMatchObject({
      run_key: "github.com/acme/ci/fix/login",
      churned_lines: null,
    });
    // A long branch is cut where runKey() cuts a key.
    expect(outcomeRunKey(REPOSITORY, "b".repeat(250))).toHaveLength(200);
  });

  test("a newer observation replaces a PR; an older or equal one is ignored", async () => {
    const { w } = await trusted();
    const first = pr(7, { churned_lines: null, observed_at: ago(5000) });
    await submit(w, [first]);
    const later = {
      ...first,
      churned_lines: 30,
      reverted: true,
      reverted_at: ago(4000),
      observed_at: ago(3000),
    };
    expect(await submit(w, [later])).toEqual({ stored: 1, ignored: 0 });
    expect(await submit(w, [first])).toEqual({ stored: 0, ignored: 1 });
    expect(await submit(w, [later])).toEqual({ stored: 0, ignored: 1 });
    const [row] = await stored(w);
    expect(row).toMatchObject({ churned_lines: 30, reverted: true });
    expect(row.observed_at.toISOString()).toBe(later.observed_at);
  });

  test("a token is used once: the same body again changes nothing, another body is a replay", async () => {
    const { w } = await trusted();
    const claims = actionsClaims(w.id);
    const token = jwt(claims);
    const body = bodyFor(w, [pr(3)]);
    expect(await ingestOutcomes(token, body, issuer.keys)).toEqual({
      stored: 1,
      ignored: 0,
    });
    expect(await ingestOutcomes(token, body, issuer.keys)).toEqual({
      stored: 0,
      ignored: 1,
    });
    expect(
      await refusal(ingestOutcomes(token, bodyFor(w, [pr(4)]), issuer.keys)),
    ).toBe("token-replayed");
    const [use] = await admin.query(
      "SELECT body_digest FROM nodrail.evidence_token_uses WHERE jti = $1",
      [claims.jti],
    );
    expect(use.body_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(await stored(w)).toHaveLength(1);
  });

  test("only from a verifier an admin let send outcomes", async () => {
    const { w, verifier } = await trusted(false);
    expect(await refusal(submit(w, [pr(1)]))).toBe("outcomes-not-accepted");
    await withWorkspace(w.owner, w.id, (context) =>
      updateVerifier(context, verifier.id, { accepts_outcomes: true }),
    );
    expect(await refusal(submit(w, [pr(1)]))).toBe("stored");
    await withWorkspace(w.owner, w.id, (context) =>
      updateVerifier(context, verifier.id, { accepts_outcomes: false }),
    );
    expect(await refusal(submit(w, [pr(2)]))).toBe("outcomes-not-accepted");
    await withWorkspace(w.owner, w.id, (context) =>
      revokeVerifier(context, verifier.id),
    );
    expect(await refusal(submit(w, [pr(2)]))).toBe("verifier-unknown");
    // What it sent before stays.
    expect(await stored(w)).toHaveLength(1);
  });

  test("refuses forged, foreign or mismatched tokens and bodies", async () => {
    const { w } = await trusted();
    const other = await createWorkspace();
    const cases: [string, () => Promise<unknown>][] = [
      [
        "token-invalid",
        () =>
          ingestOutcomes(
            jwt(actionsClaims(w.id), { key: forger.privateKey }),
            bodyFor(w, [pr(1)]),
            issuer.keys,
          ),
      ],
      ["token-invalid", () => submit(w, [pr(1)], { exp: now() - 120 })],
      [
        "audience-mismatch",
        () => submit(w, [pr(1)], { aud: `x/w/${other.id}` }),
      ],
      [
        "repository-mismatch",
        () => submit(w, [pr(1)], { repository_id: "99" }),
      ],
      [
        "verifier-unknown",
        () =>
          submit(w, [pr(1)], {
            job_workflow_ref:
              "acme/ci/.github/workflows/evidence.yml@refs/heads/dev",
          }),
      ],
      ["ref-not-allowed", () => submit(w, [pr(1)], { ref: "refs/heads/dev" })],
      [
        "environment-not-allowed",
        () => submit(w, [pr(1)], {}, { environment: "production" }),
      ],
      [
        "event-unsupported",
        () => submit(w, [pr(1)], { event_name: "pull_request_target" }),
      ],
      [
        "repository-mismatch",
        () => submit(w, [pr(1)], {}, { repository: "acme/other" }),
      ],
      [
        "repository-mismatch",
        () => submit(w, [pr(1)], {}, { repository_id: "424243" }),
      ],
      ["invalid-input", () => submit(w, [pr(1, { reverted_at: ago(1) })])],
      ["invalid-input", () => submit(w, [pr(1, { churned_lines: 101 })])],
      [
        "invalid-input",
        () => submit(w, [pr(1, { observed_at: ago(20 * DAY) })]),
      ],
      [
        "invalid-input",
        () =>
          submit(w, [
            pr(1, { observed_at: new Date(Date.now() + DAY).toISOString() }),
          ]),
      ],
      ["invalid-input", () => submit(w, [pr(1), pr(1)])],
      ["invalid-input", () => submit(w, [])],
      [
        "invalid-input",
        () =>
          submit(
            w,
            Array.from({ length: 101 }, (_, at) => pr(at + 1)),
          ),
      ],
      ["invalid-input", () => submit(w, [pr(1, { head_branch: "two words" })])],
      ["invalid-input", () => submit(w, [pr(1, { merge_sha: "abc" })])],
      [
        "invalid-input",
        () => submit(w, [pr(1)], {}, { title: "a title is never sent" }),
      ],
    ];
    for (const [code, attempt] of cases)
      expect(await refusal(attempt()), code).toBe(code);
    expect(await stored(w)).toEqual([]);
  });

  test("a token for another workspace never reaches this one", async () => {
    const { w } = await trusted();
    const other = await createWorkspace();
    expect(
      await refusal(
        ingestOutcomes(
          jwt(actionsClaims(w.id)),
          bodyFor(other, [pr(1)]),
          issuer.keys,
        ),
      ),
    ).toBe("audience-mismatch");
    expect(await stored(other)).toEqual([]);
  });
});

describe("the verifier switch", () => {
  test("only an admin turns it, a revoked verifier can't change, and each change is audited", async () => {
    const { w, verifier } = await trusted(false);
    expect(verifier.acceptsOutcomes).toBe(false);
    const viewer = await addMember(w, "viewer");
    await expect(
      withWorkspace(viewer, w.id, (context) =>
        updateVerifier(context, verifier.id, { accepts_outcomes: true }),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const on = await withWorkspace(w.owner, w.id, (context) =>
      updateVerifier(context, verifier.id, { accepts_outcomes: true }),
    );
    expect(on.acceptsOutcomes).toBe(true);
    // Again: nothing changes, nothing more is audited.
    await withWorkspace(w.owner, w.id, (context) =>
      updateVerifier(context, verifier.id, { accepts_outcomes: true }),
    );
    const audits = await admin.query(
      `SELECT decision_code FROM nodrail.audit_events
       WHERE workspace_id = $1 AND event_type = 'evidence.verifier_outcomes'`,
      [w.id],
    );
    expect(audits).toEqual([{ decision_code: "verifier_outcomes_on" }]);
    const [listed] = await withWorkspace(w.owner, w.id, listVerifiers);
    expect(listed!.acceptsOutcomes).toBe(true);
    await expect(
      withWorkspace(w.owner, w.id, (context) =>
        updateVerifier(context, verifier.id, { acceptsOutcomes: true }),
      ),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(
      withWorkspace(w.owner, w.id, (context) =>
        updateVerifier(context, randomUUID(), { accepts_outcomes: true }),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await withWorkspace(w.owner, w.id, (context) =>
      revokeVerifier(context, verifier.id),
    );
    await expect(
      withWorkspace(w.owner, w.id, (context) =>
        updateVerifier(context, verifier.id, { accepts_outcomes: false }),
      ),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  test("over the API, with a token that may write rules", async () => {
    const { w, verifier } = await trusted(false);
    const patch = (token: string, body: unknown) =>
      verifierRoute(
        new NextRequest(
          `https://test.invalid/api/v1/verifiers/${verifier.id}`,
          {
            method: "PATCH",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          },
        ),
        { params: Promise.resolve({ id: verifier.id }) },
      );
    expect(
      (await patch(await readerToken(w), { accepts_outcomes: true })).status,
    ).toBe(403);
    const writer = await withWorkspace(w.owner, w.id, (context) =>
      createApiToken(context, {
        name: "rules",
        scopes: ["rules:write"],
        expiresInDays: 30,
      }),
    );
    const answer = await patch(writer.secret, { accepts_outcomes: true });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ accepts_outcomes: true });
  });
});

// ── Cost, rates and runs, over one workspace's merged PRs ───────────────────

type World = {
  w: TestWorkspace;
  bot: TestAgent;
  viewer: Person;
};

/** A usage row as M1's ingest keeps it, written directly to set its window. */
async function usage(
  world: World,
  point: {
    branch: string;
    at: number;
    cost: string;
    model: string;
    by: "owner" | "viewer";
    signal?: "log" | "metric";
    session?: string;
  },
) {
  const viewer = point.by === "viewer";
  const at = new Date(Date.now() - point.at);
  await admin.query(
    `INSERT INTO nodrail.usage_points
       (workspace_id, environment_id, installation_id, agent_id, user_id,
        session_ref, run_ref, host, signal, source, model, cost_usd,
        temporality, window_start, window_end, point_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'claude-code', $8, $9, $10, $11,
             $12, $13, $13, $14)`,
    [
      world.w.id,
      world.w.environmentId,
      viewer ? null : world.bot.installationId,
      viewer ? null : world.bot.id,
      viewer ? world.viewer.userId : world.w.owner.userId,
      point.session ?? hex(16),
      runRefOf(outcomeRunKey(REPOSITORY, point.branch)),
      point.signal ?? "log",
      point.signal === "metric"
        ? "claude_code.cost.usage"
        : "claude_code.api_request",
      point.model,
      point.cost,
      point.signal === "metric" ? "delta" : "event",
      at,
      hex(32),
    ],
  );
}

const OPUS = "claude-opus-4-5";
const SONNET = "claude-sonnet-4-5";
const HAIKU = "claude-haiku-4-5";

describe("cost per merged and surviving PR", () => {
  let world: World;
  beforeAll(async () => {
    const { w } = await trusted();
    world = {
      w,
      bot: await createAgent(w, "bot"),
      viewer: await addMember(w, "viewer"),
    };
    await submit(w, [
      // Survived: 10 of 100 lines changed again.
      pr(1, { head_branch: "feat-a" }),
      // Changed while merging, then reverted.
      pr(2, {
        head_branch: "feat-b",
        merged_at: ago(9 * DAY),
        merged_unmodified: false,
        reverted: true,
        reverted_at: ago(8 * DAY),
        lines_added: 40,
        churned_lines: 0,
      }),
      // Churned: 60 of 100.
      pr(3, {
        head_branch: "feat-c",
        merged_at: ago(10 * DAY + 3_600_000),
        churned_lines: 60,
      }),
      // The same branch name again, merged later; its window still open.
      pr(4, {
        head_branch: "feat-a",
        merged_at: ago(3 * DAY),
        churned_lines: null,
      }),
      // No measured usage worked on it.
      pr(5, {
        head_branch: "docs",
        merged_at: ago(10 * DAY + 7_200_000),
        lines_added: 5,
        churned_lines: 0,
      }),
      // Merged long ago: outside every window.
      pr(6, { head_branch: "old", merged_at: ago(200 * DAY) }),
    ]);
    const session = hex(16);
    // #1: one event; the same session's counter isn't counted again.
    await usage(world, {
      branch: "feat-a",
      at: 11 * DAY,
      cost: "1.00",
      model: OPUS,
      by: "owner",
      session,
    });
    await usage(world, {
      branch: "feat-a",
      at: 11 * DAY,
      cost: "1.00",
      model: OPUS,
      by: "owner",
      session,
      signal: "metric",
    });
    // #4: after #1 merged, before #4 did.
    await usage(world, {
      branch: "feat-a",
      at: 4 * DAY,
      cost: "0.25",
      model: OPUS,
      by: "owner",
    });
    // After #4 merged: no PR's cost.
    await usage(world, {
      branch: "feat-a",
      at: DAY,
      cost: "5.00",
      model: OPUS,
      by: "owner",
    });
    await usage(world, {
      branch: "feat-b",
      at: 9 * DAY + 3_600_000,
      cost: "0.50",
      model: SONNET,
      by: "viewer",
    });
    await usage(world, {
      branch: "feat-c",
      at: 11 * DAY,
      cost: "2.00",
      model: OPUS,
      by: "owner",
    });
    // A run whose branch merged no PR: it lowers the merge rate.
    await usage(world, {
      branch: "feat-d",
      at: 5 * DAY,
      cost: "0.75",
      model: OPUS,
      by: "owner",
    });
    // Work on the base branch merges no PR: it isn't counted as a run.
    await usage(world, {
      branch: "main",
      at: 5 * DAY,
      cost: "0.10",
      model: HAIKU,
      by: "owner",
    });
  });

  const asOwner = <T>(read: (context: any) => Promise<T>) =>
    withWorkspace(world.w.owner, world.w.id, read);

  test("lists merged PRs, newest first, each with its run's cost up to its merge", async () => {
    const list = await asOwner((context) =>
      listOutcomes(context, "development", "30d"),
    );
    expect(list.range).toBe("30d");
    expect(
      list.outcomes.map((o) => [o.prNumber, o.costUsd, o.survived]),
    ).toEqual([
      [4, "0.25", false],
      [2, "0.5", false],
      [1, "1", true],
      [3, "2", false],
      [5, null, true],
    ]);
    expect(list.outcomes[0]).toEqual({
      repository: REPOSITORY,
      prNumber: 4,
      headBranch: "feat-a",
      mergedAt: expect.any(String),
      mergedUnmodified: true,
      reverted: false,
      churnedLines: null,
      linesAdded: 100,
      costUsd: "0.25",
      survived: false,
    });
    const week = await asOwner((context) =>
      listOutcomes(context, "development", "7d"),
    );
    expect(week.outcomes.map((o) => o.prNumber)).toEqual([4]);
  });

  test("by model: rates, churn and cost per merged and per surviving PR", async () => {
    const insights = await asOwner((context) =>
      outcomeInsights(context, "development", "30d", "model"),
    );
    expect(insights).toEqual({
      by: "model",
      // Every PR and run once, whichever way they're broken down.
      totals: {
        // feat-a, -b and -c merged; feat-d didn't, and main is no run's.
        runs: 4,
        mergeRate: 0.75,
        merged: 5,
        mergedUnmodified: 4,
        reverted: 1,
        surviving: 2,
        churnRate: 70 / 245,
        // $3.75 over the four with a measured cost (#5 had none); $3.50
        // of the settled ones over #1, the one measured survivor.
        costPerMergedUsd: "0.9375",
        costPerSurvivingUsd: "3.5",
      },
      truncated: false,
      rows: [
        {
          key: OPUS,
          label: OPUS,
          runs: 3,
          mergeRate: 2 / 3,
          merged: 3,
          mergedUnmodified: 3,
          reverted: 0,
          surviving: 1,
          churnRate: 0.35,
          costPerMergedUsd: "1.0833333333",
          // #1 and #3 are settled ($3.00); one of them survived.
          costPerSurvivingUsd: "3",
        },
        {
          key: SONNET,
          label: SONNET,
          runs: 1,
          mergeRate: 1,
          merged: 1,
          mergedUnmodified: 0,
          reverted: 1,
          surviving: 0,
          churnRate: 0,
          costPerMergedUsd: "0.5",
          costPerSurvivingUsd: null,
        },
        {
          key: "(unmeasured)",
          label: "No measured usage",
          runs: 0,
          mergeRate: null,
          merged: 1,
          mergedUnmodified: 1,
          reverted: 0,
          surviving: 1,
          churnRate: 0,
          costPerMergedUsd: null,
          costPerSurvivingUsd: null,
        },
      ],
    });
  });

  test("by person, agent and project, named", async () => {
    const person = await asOwner((context) =>
      outcomeInsights(context, "development", "30d", "person"),
    );
    expect(person.rows.map((r) => [r.label, r.merged, r.runs])).toEqual([
      ["Owner", 3, 3],
      ["viewer", 1, 1],
      ["No measured usage", 1, 0],
    ]);
    // The totals don't depend on the breakdown.
    const model = await asOwner((context) =>
      outcomeInsights(context, "development", "30d", "model"),
    );
    expect(person.totals).toEqual(model.totals);
    const agent = await asOwner((context) =>
      outcomeInsights(context, "development", "30d", "agent"),
    );
    expect(agent.rows.map((r) => [r.label, r.merged])).toEqual([
      ["bot", 3],
      ["No Nodrail agent", 1],
      ["No measured usage", 1],
    ]);
    const project = await asOwner((context) =>
      outcomeInsights(context, "development", "30d", "project"),
    );
    expect(project.rows.map((r) => [r.label, r.merged])).toEqual([
      ["No project", 4],
      ["No measured usage", 1],
    ]);
  });

  test("a person who doesn't see the whole workspace counts only their own usage", async () => {
    const insights = await withWorkspace(world.viewer, world.w.id, (context) =>
      outcomeInsights(context, "development", "30d", "model"),
    );
    expect(insights.rows.map((r) => [r.key, r.merged])).toEqual([
      [SONNET, 1],
      ["(unmeasured)", 4],
    ]);
    expect(insights.totals).toMatchObject({
      runs: 1,
      mergeRate: 1,
      merged: 5,
      // Their $0.50 over #2, the one PR whose cost they see; it was
      // reverted, so nothing they measured survived.
      costPerMergedUsd: "0.5",
      costPerSurvivingUsd: null,
    });
    const list = await withWorkspace(world.viewer, world.w.id, (context) =>
      listOutcomes(context, "development", "30d"),
    );
    expect(list.outcomes.map((o) => o.costUsd)).toEqual([
      null,
      "0.5",
      null,
      null,
      null,
    ]);
  });

  test("a connected run on the branch, and a local run by its key's hash, show their latest PR", async () => {
    const key = outcomeRunKey(REPOSITORY, "feat-a");
    const [run]: { id: string }[] = await admin.query(
      `INSERT INTO nodrail.runs (workspace_id, environment_id, installation_id, key)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [world.w.id, world.w.environmentId, world.bot.installationId, key],
    );
    const summary = await asOwner((context) =>
      getRunSummary(context, "development", run!.id),
    );
    expect(summary.outcome).toMatchObject({ prNumber: 4, costUsd: "0.25" });
    const listed = await asOwner((context) => listRuns(context, "development"));
    expect(listed.runs.find((r) => r.id === run!.id)!.outcome).toEqual(
      summary.outcome,
    );

    const secret = await reportingToken(world.w, world.w.owner);
    const answer = await send(secret, [
      span("nodrail.run.event", {
        "nodrail.machine": MACHINE,
        "nodrail.host": "claude-code",
        "nodrail.run": runRefOf(outcomeRunKey(REPOSITORY, "feat-c")),
        "nodrail.run.event": "step.started",
        "nodrail.agent": "dev",
        "nodrail.step": "s1",
      }),
    ]);
    expect(answer.status).toBe(200);
    const [local] = await asOwner((context) =>
      listLocalRuns(context, "development"),
    );
    expect(local!.outcome).toMatchObject({
      prNumber: 3,
      costUsd: "2",
      survived: false,
    });
  });

  test("the routes answer the same, in snake_case, to a read token", async () => {
    const token = await readerToken(world.w);
    const get = async (
      route: typeof insightsRoute,
      path: string,
    ): Promise<Row> =>
      (
        await route(
          new NextRequest(`https://test.invalid/api/v1/${path}`, {
            headers: { authorization: `Bearer ${token}` },
          }),
          { params: Promise.resolve({}) },
        )
      ).json();
    const list = await asOwner((context) =>
      listOutcomes(context, "development", "30d"),
    );
    expect(await get(outcomesRoute.GET, "outcomes")).toEqual(toWire(list));
    const insights = await asOwner((context) =>
      outcomeInsights(context, "development", "90d", "agent"),
    );
    expect(
      await get(insightsRoute, "insights/outcomes?range=90d&by=agent"),
    ).toEqual(toWire(insights));
    const refused = await insightsRoute(
      new NextRequest("https://test.invalid/api/v1/insights/outcomes?by=repo", {
        headers: { authorization: `Bearer ${token}` },
      }),
      { params: Promise.resolve({}) },
    );
    expect(refused.status).toBe(422);
  });

  test("another workspace sees none of it", async () => {
    const other = await createWorkspace();
    const seen = await withWorkspace(other.owner, other.id, (context) =>
      context.manager.query("SELECT id FROM nodrail.pr_outcomes"),
    );
    expect(seen).toEqual([]);
    const own = await asOwner((context) =>
      context.manager.query("SELECT id FROM nodrail.pr_outcomes"),
    );
    expect(own).toHaveLength(6);
  });
});

describe("a window with more PRs than one read counts", () => {
  test("says the figures are cut short, and counts the newest", async () => {
    const { w } = await trusted();
    await submit(w, [pr(1)]);
    // 5,000 more, written directly: the newest are #2 onwards.
    await admin.query(
      `INSERT INTO nodrail.pr_outcomes
         (workspace_id, environment_id, verifier_id, repository_id, repository,
          pr_number, head_branch, base_branch, merge_sha, merged_at,
          merged_unmodified, reverted, lines_added, lines_removed,
          churn_window_days, churned_lines, run_key, run_ref, observed_at)
       SELECT o.workspace_id, o.environment_id, o.verifier_id, o.repository_id,
              o.repository, o.pr_number + g, o.head_branch, o.base_branch,
              o.merge_sha, o.merged_at + make_interval(secs => g),
              o.merged_unmodified, o.reverted, o.lines_added, o.lines_removed,
              o.churn_window_days, o.churned_lines, o.run_key, o.run_ref,
              o.observed_at
       FROM nodrail.pr_outcomes o, generate_series(1, 5000) g
       WHERE o.workspace_id = $1`,
      [w.id],
    );
    const insights = await withWorkspace(w.owner, w.id, (context) =>
      outcomeInsights(context, "development", "30d", "model"),
    );
    expect(insights.truncated).toBe(true);
    expect(insights.totals.merged).toBe(5000);
    expect(insights.rows.map((r) => r.merged)).toEqual([5000]);
  });
});

describe("the route", () => {
  const post = ciPost(outcomesRoute.POST, "outcomes");

  test("answers refusals with their code", async () => {
    await refusesUnsigned(post, MAX_OUTCOME_BODY_BYTES);
    const text = await post("not json", { authorization: "Bearer a.b.c" });
    expect(text.status).toBe(422);
  });
});

describe("retention", () => {
  test("forgets outcomes a year after their merge", async () => {
    const { w } = await trusted();
    await submit(w, [pr(1), pr(2)]);
    await admin.query(
      `UPDATE nodrail.pr_outcomes SET merged_at = now() - interval '400 days'
       WHERE workspace_id = $1 AND pr_number = 1`,
      [w.id],
    );
    await applyRetention();
    expect((await stored(w)).map((row) => row.pr_number)).toEqual([2]);
  });
});

describe("migration", () => {
  test(
    "goes down and up again: the table, the switch and its one grant",
    () =>
      withMigrationScratch(
        `${backendTestDatabase().database}_outcomes`,
        [PrOutcomes9999990000000],
        async ({ owner, seed, ownerUrl }) => {
          const state = async () => {
            const [row] = await seed.query(
              `SELECT to_regclass('nodrail.pr_outcomes') IS NOT NULL AS outcomes,
                      EXISTS (SELECT 1 FROM information_schema.columns
                              WHERE table_schema = 'nodrail'
                                AND table_name = 'evidence_verifiers'
                                AND column_name = 'accepts_outcomes') AS switch`,
            );
            return row;
          };
          expect(await state()).toEqual({ outcomes: true, switch: true });
          const [grants] = await seed.query(
            `SELECT has_column_privilege('nodrail_app', 'nodrail.evidence_verifiers', 'accepts_outcomes', 'UPDATE') AS switch,
                    has_column_privilege('nodrail_app', 'nodrail.evidence_verifiers', 'name', 'UPDATE') AS name,
                    has_table_privilege('nodrail_member_read', 'nodrail.pr_outcomes', 'SELECT') AS read,
                    has_table_privilege('nodrail_member_read', 'nodrail.pr_outcomes', 'INSERT') AS write,
                    (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class
                     WHERE oid = 'nodrail.pr_outcomes'::regclass) AS rls`,
          );
          expect(grants).toEqual({
            switch: true,
            name: false,
            read: true,
            write: false,
            rls: true,
          });
          revertMigrationsThrough(ownerUrl, "PrOutcomes");
          expect(await state()).toEqual({ outcomes: false, switch: false });
          // A verifier from before: it doesn't send outcomes until an admin says.
          await seed.query("SET session_replication_role = replica");
          const id = randomUUID();
          await seed.query(
            `INSERT INTO nodrail.evidence_verifiers
               (id, workspace_id, name, environment_ids, repository_id,
                repository, job_workflow_ref, created_by)
             VALUES ($1, $2, 'github-actions', ARRAY[$3]::uuid[], '1',
                     'acme/ci', 'acme/ci/.github/workflows/o.yml@refs/heads/main', $4)`,
            [id, randomUUID(), randomUUID(), randomUUID()],
          );
          await owner.runMigrations();
          expect(await state()).toEqual({ outcomes: true, switch: true });
          const [verifier] = await seed.query(
            "SELECT accepts_outcomes FROM nodrail.evidence_verifiers WHERE id = $1",
            [id],
          );
          expect(verifier.accepts_outcomes).toBe(false);
        },
      ),
    120_000,
  );
});
