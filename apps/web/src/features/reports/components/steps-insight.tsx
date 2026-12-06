import type { MeasureValue, QueryAnswer } from "@nodrail/sdk";
import { DataTitle } from "@/components/app/data-table";
import type { ReportWindow } from "@/contracts/v1/reports";
import { shareLabel } from "../presentation";
import { InsightSection, InsightTable } from "./insight-parts";

/**
 * The console's step query: the measures a scorecard reads, grouped by any
 * field of a step's record or a declared key. The same query runs with
 * `nodrail runs query`, MCP `query_steps` and `GET /runs/steps`.
 */
export const CONSOLE_MEASURES = [
  "count",
  "first_pass",
  "gate_fail_rate",
  "sum(usage.usd)",
  "per_merged(usage.usd)",
];

const HEADINGS = [
  "Steps",
  "First pass",
  "Gate holds",
  "Reported spend",
  "Per merged PR",
];

function shown(value: MeasureValue | undefined) {
  if (value === null || value === undefined) return "—";
  if (typeof value === "number") return String(value);
  if ("held" in value) return shareLabel({ count: value.held, of: value.of });
  if ("merged" in value)
    return value.merged && value.sum !== null
      ? `$${Number((value.sum / value.merged).toFixed(4))}`
      : "—";
  return shareLabel(value);
}

function Grouping({
  groupBy,
  days,
  invalid,
}: {
  groupBy: string;
  days: ReportWindow;
  invalid?: string;
}) {
  return (
    <form method="get" className="mb-3 flex flex-wrap items-end gap-2">
      <input type="hidden" name="days" value={days} />
      <label className="grid gap-1 text-sm">
        Group by
        <input
          name="group_by"
          defaultValue={invalid ?? groupBy}
          aria-invalid={invalid !== undefined || undefined}
          aria-describedby={
            invalid !== undefined ? "steps-group-error" : undefined
          }
          placeholder="agent, value.team or key.issue"
          className="h-9 min-w-56 rounded-md border border-border bg-background px-2"
        />
      </label>
      <button
        className="h-9 rounded-md border border-border px-3 text-sm"
        type="submit"
      >
        Group steps
      </button>
      {invalid !== undefined && (
        <p
          id="steps-group-error"
          role="alert"
          className="basis-full text-sm text-destructive"
        >
          {`"${invalid}" isn't a field path or key. Use up to five names joined by dots, such as agent, verdict or value.team, or key.<name> for a declared key. The steps below are grouped by agent.`}
        </p>
      )}
    </form>
  );
}

const ABOUT =
  "First pass compares each run's first step of a checked agent with the current gates. Gate holds count the calls a gate covers and those it held, whoever decided them. Per merged PR divides the reported spend of the steps before each merge by the pull requests merged. Field values and spend come from the receipts agents report about their own work.";

export function StepsInsight({
  answer,
  days,
  invalidGroup,
}: {
  answer: QueryAnswer;
  days: ReportWindow;
  invalidGroup?: string;
}) {
  return (
    <InsightSection question="Agent steps" description={ABOUT}>
      <Grouping
        groupBy={answer.group_by ?? "agent"}
        days={days}
        invalid={invalidGroup}
      />
      {answer.truncated && (
        <p role="status" className="mb-2 text-sm text-muted-foreground">
          {`More than ${answer.rows.length} groups: the first ${answer.rows.length} are shown. Narrow the window or group by a field with fewer values.`}
        </p>
      )}
      <InsightTable
        label="Agent steps"
        empty={answer.rows.length ? null : "No finished steps in this window."}
        headings={[answer.group_by ?? "All", ...HEADINGS]}
      >
        {answer.rows.map(({ group, values }) => (
          <tr key={JSON.stringify(group)}>
            <td>
              <DataTitle>
                {group === null ? "No value" : String(group)}
              </DataTitle>
            </td>
            {CONSOLE_MEASURES.map((measure) => (
              <td key={measure}>{shown(values[measure])}</td>
            ))}
          </tr>
        ))}
      </InsightTable>
    </InsightSection>
  );
}
