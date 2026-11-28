import type { RunStopDto } from "@/contracts/v1/stops";

/** Who stopped a run, as people read it: "Ana Ruiz" or "loop guard no-repeats". */
export const stoppedBy = ({ by }: Pick<RunStopDto, "by">) =>
  by.kind === "guard" ? `loop guard ${by.guard}` : by.name;
