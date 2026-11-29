import { Card } from "@/components/app/card";
import { DataEmpty } from "@/components/app/data-table";
import { ItemList, ItemRow } from "@/components/app/item-list";
import { StatusBadge } from "@/components/app/status-badge";
import type { RunConflictDto } from "@/contracts/v1/coordination";
import type { RunGuardEventDto } from "@/contracts/v1/dashboard";
import { runLabel } from "@/features/live/presentation";
import { plural } from "@/lib/text";
import { formatUtc } from "@/lib/time";

const guardWords: Record<RunGuardEventDto["kind"], string> = {
  denied: "denied a repeated call",
  stopped: "stopped the run",
};

/**
 * What the run's loop guards did, the newest first: each repeated call one
 * denied (the agent was told to change course and retry), and each time
 * one stopped the run. Named by the ids their rules file declares.
 */
export function RunGuardsPanel({ guards }: { guards: RunGuardEventDto[] }) {
  return (
    <section aria-label="Loop guards" data-slot="run-guards">
      <Card
        title="Loop guards"
        description="Repeated calls a guard denied in this run, and the stops a guard made."
      >
        {guards.length ? (
          <ItemList>
            {guards.map((guard, at) => (
              <ItemRow key={`${guard.at}-${at}`} data-slot="run-guard">
                <span className="text-ui">
                  <span className="font-mono text-xs font-semibold">
                    {guard.id}
                  </span>{" "}
                  {guardWords[guard.kind]}
                </span>
                <span className="flex items-center gap-2 text-xs text-muted-foreground">
                  <StatusBadge
                    tone={guard.kind === "stopped" ? "danger" : "warning"}
                  >
                    {guard.kind === "stopped" ? "Stopped" : "Denied"}
                  </StatusBadge>
                  {formatUtc(guard.at)}
                </span>
              </ItemRow>
            ))}
          </ItemList>
        ) : (
          <DataEmpty>No loop guard has fired in this run.</DataEmpty>
        )}
      </Card>
    </section>
  );
}

/**
 * Other runs that changed the same files as this one, counted by digest
 * (no path ever leaves the machine): merge them with care.
 */
export function RunOverlapsPanel({ overlaps }: { overlaps: RunConflictDto[] }) {
  return (
    <section aria-label="Overlapping runs" data-slot="run-overlaps">
      <Card
        title="Overlapping runs"
        description="Runs that changed files this run changed, in the same repository. Files are compared by digest only."
      >
        {overlaps.length ? (
          <ItemList>
            {overlaps.map((overlap) => (
              <ItemRow key={overlap.runs[1]} data-slot="run-overlap">
                <span className="font-mono text-xs font-semibold">
                  {runLabel(overlap.runs[1])}
                </span>
                <span className="text-xs text-muted-foreground">
                  {plural(overlap.paths, "shared file")}
                </span>
              </ItemRow>
            ))}
          </ItemList>
        ) : (
          <DataEmpty>No other run changed the same files.</DataEmpty>
        )}
      </Card>
    </section>
  );
}
