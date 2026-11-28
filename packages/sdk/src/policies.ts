// Every policy document, by version. The schemas themselves are in
// policy-schema.ts; version 5 is in coordinated-document.ts, which builds on
// the version 4 shape, so this module only joins them. Keeping the union
// apart from the shapes it reads leaves no import cycle between them.
import { z } from "zod";
import { documentV5 } from "./coordinated-document.ts";
import {
  checkAccountable,
  documentV1,
  documentV2,
  documentV3,
  documentV4,
} from "./policy-schema.ts";

export * from "./policy-schema.ts";
export * from "./coordination-rules.ts";
export * from "./telemetry-budget.ts";
export {
  COORDINATED_DOCUMENT_VERSION,
  documentV5,
} from "./coordinated-document.ts";

/**
 * Version 5 checks what version 4 does, with its run limits' and path locks'
 * ids among the rest. A decision names the entry that won, so a loop guard
 * can't share any of those ids either.
 */
const coordinated = documentV5
  .superRefine(checkAccountable)
  .superRefine((document, context) => {
    const seen = new Set(
      [
        ...document.rules,
        ...document.gates,
        ...document.budgets,
        ...document.limits,
        ...document.run_limits,
        ...document.path_locks,
      ].map(({ id }) => id),
    );
    document.guards.forEach((guard, index) => {
      if (seen.has(guard.id))
        context.addIssue({
          code: "custom",
          path: ["guards", index, "id"],
          message:
            "Rule, gate, budget and guard ids must be unique within a policy document",
        });
      seen.add(guard.id);
    });
  });

export const policyDocument = z.discriminatedUnion("version", [
  documentV1,
  documentV2,
  documentV3,
  documentV4,
  coordinated,
]);
export type PolicyDocument = z.infer<typeof policyDocument>;
