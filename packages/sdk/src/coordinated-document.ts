import { z } from "zod";
import { documentV4Shape } from "./policy-schema.ts";
// M4
import { loopGuard } from "./loop-guard.ts";

export const COORDINATED_DOCUMENT_VERSION = 5 as const;
export const documentV5 = z
  .object({
    ...documentV4Shape,
    version: z.literal(COORDINATED_DOCUMENT_VERSION),
    // M4
    guards: z.array(loopGuard).max(50),
  })
  .strict();
