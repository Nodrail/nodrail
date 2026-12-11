// A call a connector mediated, as the run ledger records it: what its input
// and result checks said, and what happened at the provider.
import { z } from "zod";

const at = z.iso.datetime({ offset: true });
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);

/** Issues name a path and a code, never a value. */
export const issueList = z
  .array(
    z.object({ path: z.string().max(400), code: z.string().max(40) }).strict(),
  )
  .max(20);

/**
 * A mediated connection call's input (S03, S06) or result (S04) checked
 * against its declared contract where the call ran. `values` is the
 * reporting projection of a valid value, never the full one; issues name a
 * path and a code. `unsupported`: the result couldn't be read as a value at
 * all (`reason` says how), which is never valid.
 */
export const contractCheck = z
  .object({
    surface: z.enum(["S03", "S04", "S06"]),
    name: z
      .string()
      .regex(/^(?:input|output):[a-z0-9_-]{1,64}\.[a-z0-9_-]{1,128}$/),
    shape: z.string().min(1).max(63),
    contract: digest,
    projection: digest,
    state: z.enum(["valid", "invalid", "unsupported"]),
    at: z.literal("local"),
    issues: issueList,
    reason: z.enum(["not-json", "content-form"]).nullable(),
    values: z.record(z.string(), z.unknown()).nullable(),
  })
  .strict()
  .refine((check) => check.state === "valid" || check.values === null, {
    path: ["values"],
    message: "Only a valid value has values",
  });
export type ContractCheck = z.infer<typeof contractCheck>;

/**
 * A call a connector mediated (runtime-observed): what its input and result
 * checks said, and what happened at the provider. Execution and result
 * validity stay apart: a provider can succeed and return an invalid result.
 * `delivered`: whether the result reached the agent as usable.
 */
export const mediatedCall = z
  .object({
    type: z.literal("connection.call"),
    /** Stable across retries: the connector's id for this call. */
    event: z.uuid(),
    connection: z.string().regex(/^[a-z0-9_-]{1,64}$/),
    operation: z.string().regex(/^[a-z0-9_-]{1,128}$/),
    occurred_at: at,
    producer: z
      .object({
        class: z.literal("runtime-observed"),
        id: z.string().regex(/^connector:[a-z0-9_-]{1,64}$/),
      })
      .strict(),
    input: contractCheck.nullable(),
    /**
     * `fingerprint` of the call's arguments: the `input_sha256` the host
     * hook gave the same call, which joins it to the call's reservation.
     */
    input_sha256: digest.optional(),
    execution: z.enum(["succeeded", "failed", "not-called", "unknown"]),
    result: contractCheck.nullable(),
    delivered: z.boolean(),
  })
  .strict()
  .refine(
    (call) =>
      call.input?.state !== "invalid" || call.execution === "not-called",
    {
      path: ["execution"],
      message: "An invalid input never reaches the provider",
    },
  );
export type MediatedCall = z.infer<typeof mediatedCall>;
