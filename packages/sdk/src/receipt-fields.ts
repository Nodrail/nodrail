// The keys a fixed receipt block reads, apart from receipts.ts so the
// surface inventory (tests/surface.test.ts) can list them without making
// them part of the published `@nodrail/sdk/receipts` entry.
import { z } from "zod";

/** The fixed receipt's keys, read from the block an agent ends with. */
export const fixedReceipt = z
  .object({
    verdict: z.unknown().optional(),
    findings: z.array(z.unknown()).max(50).optional(),
    tokens: z.number().nonnegative().finite().optional(),
    usd: z.number().nonnegative().finite().optional(),
    reason: z.unknown().optional(),
    lesson: z.unknown().optional(),
  })
  // Other keys are the agent's notes. `agent` is ignored: who ran comes from the dispatch.
  .passthrough();
