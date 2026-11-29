import { MEASURED_USAGE_LABEL, type RunUsageDto } from "@/contracts/v1/usage";
import { usageLabel } from "../presentation";

/** A run's measured usage in a table cell, or a dash when none arrived. */
export function UsageCell({ usage }: { usage: RunUsageDto | null }) {
  if (!usage) return <td data-blank>—</td>;
  return (
    <td data-slot="run-usage">
      {usageLabel(usage)}
      <small>{MEASURED_USAGE_LABEL}</small>
    </td>
  );
}
