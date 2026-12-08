// Taking receipt text out of what Cloud kept before receipt text was local
// first: the free text of a declared receipt's value kept with its run step,
// the agent-written prose in that step's refusal reason, and the text of
// the receipt events kept of it (authoritative and reported alike) before
// a cut-off. The ScrubReceiptText migration runs this up to its own start,
// and `scripts/scrub-receipt-text.ts --before <cutover>` once more after a
// deploy, for the rows an older server wrote until the new one took over.
// Events after the cut-off are the new server's: never touched.
//
// It reads resolved shapes as stored, never through the engine, so a later
// engine can't change what it keeps: a value keeps what its contract shares
// (the engine's rule: `share` as resolved; free text local and any other
// value shared when it says nothing), and nothing classified or
// undeclared. Shared text is redacted and capped with the SDK's own
// `sharedText`, as `cloudValue` does, since an older server may have kept
// it whole. Without its contract revision, an event is read with its
// registered projection; with neither, nothing is declared, so the value
// keeps nothing. Rows go 500 at a time,
// each batch in a transaction that waits at most 3 s for a lock and is
// tried again a few times when it can't get one or loses a deadlock;
// counts are taken only once a batch has committed. The policy swap around
// them waits far less: it locks four tables live writers use, and each of
// their queries queues behind it while it waits. Running it again with the
// same cut-off changes nothing: a scrubbed step is marked `shared-only`, which the new
// server writes too, and a row is written only when its value changes. A
// step already marked has only its shared text redacted and capped: an
// earlier scrub kept that text whole.
import { parseArgs } from "node:util";
import { sharedText, textBudget } from "@nodrail/sdk/shapes";
import type { QueryRunner } from "typeorm";
import { safeCode } from "../../contracts/v1/issue-codes";

const steps = "nodrail.run_steps";
const events = "nodrail.contract_events";
const revisions = "nodrail.contract_revisions";
const projections = "nodrail.contract_projections";
const BATCH = 500;
const TRIES = 5;
const POLICY = "receipt_text_scrub";

/** A step whose kept value holds no unshared text, as lists may show it. */
export const SHARED_ONLY = "shared-only";

type Property = {
  type?: string;
  classification?: string | null;
  share?: string;
  properties?: Record<string, Property>;
  of?: Property;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isText = (property: Property) =>
  property.type === "string" ||
  (property.type === "list" && property.of?.type === "string");

/** Whether a value may be kept: shared, as declared, and not classified. */
const isShared = (property: Property) =>
  !property.classification &&
  (property.share ?? (isText(property) ? "local" : "cloud")) === "cloud";

type Budget = ReturnType<typeof textBudget>;

/**
 * How a value is kept: `shared` keeps what its contract shares and drops
 * the rest; `text` only redacts and caps the shared text of a value already
 * kept that way, so what it can't read stays as it is.
 */
type Keep = { budget: Budget; only: "shared" | "text" };

function keptValue(property: Property, value: unknown, keep: Keep): unknown {
  if (!isShared(property)) return keep.only === "text" ? value : undefined;
  // Text an older server kept may never have been redacted or capped: it is
  // now, as the hook and the server do before keeping any (`cloudValue`).
  if (isText(property)) {
    const type = property.type === "string" ? "string" : "list";
    return sharedText({ type }, value, keep.budget);
  }
  const unread = keep.only === "text" ? value : undefined;
  if (property.type === "object")
    return isRecord(value)
      ? keptObject(property.properties ?? {}, value, keep)
      : unread;
  if (property.type === "list" && property.of)
    return Array.isArray(value)
      ? value.map((item) => keptValue(property.of!, item, keep))
      : unread;
  return value;
}

function keptObject(
  properties: Record<string, Property>,
  value: Record<string, unknown>,
  keep: Keep,
) {
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) => {
      const property = Object.hasOwn(properties, key)
        ? properties[key]
        : undefined;
      const kept = property
        ? keptValue(property, item, keep)
        : keep.only === "text"
          ? item
          : undefined;
      return kept === undefined ? [] : [[key, kept]];
    }),
  );
}

/**
 * What a stored value keeps: what its contract shares, its text redacted
 * and capped; without one, nothing.
 */
export function scrubbedValue(
  value: unknown,
  schema: { properties?: Record<string, Property> } | null,
  only: Keep["only"] = "shared",
) {
  if (!isRecord(value)) return value;
  // Without its contract, a value already kept as shared-only can't be read
  // again: it stays as it is.
  if (only === "text" && !schema) return value;
  return keptObject(schema?.properties ?? {}, value, {
    budget: textBudget(),
    only,
  });
}

/** The setup is out of date: what a receipt read with another contract says. */
export const OUT_OF_DATE =
  "the hook's receipt contract is out of date: run nodrail apply";

type Issue = { path: string; code: string };

/**
 * Why a receipt isn't usable, from paths and codes only, never prose that
 * could quote what the agent wrote: the reason Cloud keeps and answers.
 */
export function reasonFrom(
  state: "missing" | "invalid",
  issues: readonly Issue[],
) {
  if (state === "missing") return "no receipt ended the step's final message";
  if (issues.length > 0 && issues.every(({ code }) => code === "contract"))
    return OUT_OF_DATE;
  const list = issues.map(({ path, code }) => `${path}: ${code}`).join(", ");
  return `the receipt doesn't follow its contract${list ? ` (${list})` : ""}`;
}

/** A kept record's issues with allowed codes, and its reason from them. */
function scrubbedRecord(record: Record<string, unknown>) {
  const issues = (Array.isArray(record.issues) ? record.issues : [])
    .filter(isRecord)
    .map((issue) => ({
      path: typeof issue.path === "string" ? issue.path : "(value)",
      code: safeCode(issue.code),
    }));
  const state = record.state;
  return {
    issues,
    reason:
      state === "missing" || state === "invalid"
        ? reasonFrom(state, issues)
        : null,
  };
}

type Row = {
  id: string;
  /** A step already marked shared-only: only its shared text is redacted and capped. */
  marked?: boolean;
  value: unknown;
  schema: Property | null;
  record?: Record<string, unknown> | null;
};

/** Lock contention worth another try: a lock wait that timed out, or a deadlock Postgres broke by failing this transaction. */
const RETRYABLE = new Set(["55P03", "40P01"]);
const contended = (error: unknown) => {
  const failure = error as { driverError?: { code?: string }; code?: string };
  return RETRYABLE.has(failure?.driverError?.code ?? failure?.code ?? "");
};

/**
 * How long the policy swap waits for each table's exclusive lock. Writers
 * queue behind that wait, so it stays well under the app's own 3 s (or they
 * fail BUSY), and under Postgres's deadlock_timeout (1 s), so in a lock
 * cycle with a writer the swap gives way first and the writer goes on.
 */
const SWAP_WAIT = "200ms";

/** One transaction that waits at most `wait` for a lock, tried a few times. */
async function briefly<T>(
  runner: QueryRunner,
  work: () => Promise<T>,
  wait = "3s",
) {
  for (let attempt = 1; ; attempt += 1) {
    await runner.startTransaction();
    try {
      await runner.query("SELECT set_config('lock_timeout', $1, true)", [wait]);
      const result = await work();
      await runner.commitTransaction();
      return result;
    } catch (error) {
      await runner.rollbackTransaction();
      if (!contended(error) || attempt >= TRIES) throw error;
      await new Promise((done) => setTimeout(done, attempt * 1000));
    }
  }
}

type Tally = { changed: number; withoutRevision: number };

/**
 * Rewrites rows `select` picks, a batch at a time, in id order. `write`
 * answers whether it changed the row; what a batch changed counts only
 * once it has committed.
 */
async function inBatches(
  runner: QueryRunner,
  select: string,
  parameters: unknown[],
  write: (row: Row) => Promise<boolean>,
): Promise<Tally> {
  const total: Tally = { changed: 0, withoutRevision: 0 };
  let after: string | null = null;
  do {
    const done = await briefly(runner, async () => {
      const rows = (await runner.query(select, [
        after,
        BATCH,
        ...parameters,
      ])) as Row[];
      const tally: Tally = { changed: 0, withoutRevision: 0 };
      for (const row of rows)
        if (await write(row)) {
          tally.changed += 1;
          if (!row.schema && isRecord(row.value)) tally.withoutRevision += 1;
        }
      return { last: rows.at(-1)?.id ?? null, tally };
    });
    total.changed += done.tally.changed;
    total.withoutRevision += done.tally.withoutRevision;
    after = done.last;
  } while (after !== null);
  return total;
}

/** An UPDATE's changed-row count, as TypeORM answers it for Postgres. */
const changedRows = (result: unknown) =>
  Array.isArray(result) && typeof result[1] === "number" ? result[1] : 0;

export type ScrubCounts = {
  /** Steps and events changed. */
  steps: number;
  events: number;
  /** Of those, rows with no contract revision or projection: nothing of their value stayed. */
  withoutRevision: number;
};

function scrubSteps(runner: QueryRunner) {
  return inBatches(
    runner,
    `SELECT s.id, s.receipt->'contract'->'value' AS value,
            s.receipt->'contract' AS record, r.schema,
            s.receipt->>'text' IS NOT DISTINCT FROM '${SHARED_ONLY}' AS marked
     FROM ${steps} s
     LEFT JOIN ${revisions} r
       ON r.workspace_id = s.workspace_id AND r.surface = 'receipt'
      AND r.digest = s.receipt->'contract'->>'contract'
     WHERE s.receipt ? 'contract'
       AND ($1::uuid IS NULL OR s.id > $1)
     ORDER BY s.id LIMIT $2
     FOR UPDATE OF s`,
    [],
    async (row) => {
      if (row.marked) return capSharedText(runner, row);
      const { issues, reason } = scrubbedRecord(row.record ?? {});
      const value = isRecord(row.value)
        ? scrubbedValue(row.value, row.schema)
        : row.value;
      const result: unknown = await runner.query(
        `UPDATE ${steps}
         SET receipt = jsonb_set(jsonb_set(jsonb_set(receipt,
               '{contract,value}', $2::jsonb),
               '{contract,issues}', $3::jsonb),
               '{contract,reason}', $4::jsonb)
             || '{"text":"${SHARED_ONLY}"}'
         WHERE id = $1 AND receipt->>'text' IS DISTINCT FROM '${SHARED_ONLY}'`,
        [
          row.id,
          JSON.stringify(value ?? null),
          JSON.stringify(issues),
          JSON.stringify(reason),
        ],
      );
      return changedRows(result) > 0;
    },
  );
}

/**
 * A step marked shared-only by an earlier scrub, which kept shared text
 * whole: its value's shared text redacted and capped, and nothing else
 * changed. Written only when that changes it, so running again doesn't.
 */
async function capSharedText(runner: QueryRunner, row: Row) {
  const value = scrubbedValue(row.value, row.schema, "text");
  const result: unknown = await runner.query(
    `UPDATE ${steps}
     SET receipt = jsonb_set(receipt, '{contract,value}', $2::jsonb)
     WHERE id = $1 AND receipt->'contract'->'value' IS DISTINCT FROM $2::jsonb`,
    [row.id, JSON.stringify(value ?? null)],
  );
  return changedRows(result) > 0;
}

/** Receipt events kept before `before`, read with their revision, else their projection. */
function scrubEvents(runner: QueryRunner, before: Date) {
  return inBatches(
    runner,
    `SELECT e.id, e.payload AS value, COALESCE(r.schema, p.schema) AS schema
     FROM ${events} e
     LEFT JOIN ${revisions} r
       ON r.workspace_id = e.workspace_id AND r.surface = 'receipt'
      AND r.digest = e.contract_digest
     LEFT JOIN LATERAL (
       SELECT schema FROM ${projections}
       WHERE workspace_id = e.workspace_id AND digest = e.projection_digest
       LIMIT 1
     ) p ON true
     WHERE e.surface = 'receipt' AND e.payload <> '{}'
       AND e.received_at < $3
       AND ($1::uuid IS NULL OR e.id > $1)
     ORDER BY e.id LIMIT $2
     FOR UPDATE OF e`,
    [before],
    async (row) => {
      const result: unknown = await runner.query(
        `UPDATE ${events} SET payload = $2::jsonb
         WHERE id = $1 AND payload IS DISTINCT FROM $2::jsonb`,
        [row.id, JSON.stringify(scrubbedValue(row.value, row.schema))],
      );
      return changedRows(result) > 0;
    },
  );
}

/**
 * Scrubs receipt text from every step the new server didn't write, and
 * from receipt events kept before `before`, as the owner (row security
 * binds it too, so it is lifted for this alone). Answers how many rows it
 * changed, and how many of those had no contract revision or projection.
 */
export async function scrubReceiptText(
  runner: QueryRunner,
  before: Date,
): Promise<ScrubCounts> {
  const tables = [steps, events, revisions, projections];
  await briefly(
    runner,
    () =>
      runner.query(
        tables
          .map(
            (table) => `DROP POLICY IF EXISTS ${POLICY} ON ${table};
            CREATE POLICY ${POLICY} ON ${table}
              TO CURRENT_USER USING (true) WITH CHECK (true);`,
          )
          .join("\n"),
      ),
    SWAP_WAIT,
  );
  try {
    const scrubbedSteps = await scrubSteps(runner);
    const scrubbedEvents = await scrubEvents(runner, before);
    return {
      steps: scrubbedSteps.changed,
      events: scrubbedEvents.changed,
      withoutRevision:
        scrubbedSteps.withoutRevision + scrubbedEvents.withoutRevision,
    };
  } finally {
    await briefly(
      runner,
      () =>
        runner.query(
          tables
            .map((table) => `DROP POLICY IF EXISTS ${POLICY} ON ${table};`)
            .join("\n"),
        ),
      SWAP_WAIT,
    );
  }
}

/**
 * The script's `--before`: the cutover, an ISO time with its zone. It is
 * required: without it the script can't tell the new server's events.
 */
export function cutoverOf(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: { before: { type: "string" } },
    strict: true,
  });
  const text = values.before ?? "";
  const at = /^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})$/.test(text)
    ? new Date(text)
    : null;
  if (!at || Number.isNaN(at.getTime()))
    throw new Error(
      "Give --before with the cutover time, as an ISO time with its zone (2026-12-02T10:00:00Z): events kept from then on are the new server's",
    );
  return at;
}
