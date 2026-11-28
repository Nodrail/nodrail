import { z } from "zod";
// From policy-schema.ts, which policies.ts re-exports: policies.ts's union
// holds documentV5, so reading it from there would be a load cycle.
import { documentV4Shape } from "./policy-schema.ts";
// M4
import { loopGuard } from "./loop-guard.ts";
// M5
import { pathLock, runLimit } from "./coordination-rules.ts";
// M2
import { anyLimit } from "./telemetry-budget.ts";

export const COORDINATED_DOCUMENT_VERSION = 5 as const;
export const documentV5 = z
  .object({
    ...documentV4Shape,
    version: z.literal(COORDINATED_DOCUMENT_VERSION),
    // M4
    guards: z.array(loopGuard).max(50),
    // M5
    run_limits: z.array(runLimit).max(20),
    path_locks: z.array(pathLock).max(20),
    // M2
    limits: z.array(anyLimit).max(50),
  })
  .strict();
