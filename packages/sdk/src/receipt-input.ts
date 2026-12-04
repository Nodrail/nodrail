// What a connected hook sends for a finished step's declared receipt
// (`checkedReceipt`), as the control plane takes it. Bounded, and every
// name in it is a declared path or a code: never the agent's words.
import { z } from "zod";

const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);

/**
 * A receipt the hook read against its declared contract, as it is sent:
 * never the block as written. A valid one carries only what may leave the
 * machine (`cloudValue`); issues name a declared path and a code.
 */
export const checkedReceiptInput = z
  .object({
    contract: digest,
    state: z.enum(["valid", "invalid", "missing"]),
    value: z.record(z.string(), z.unknown()).nullable(),
    issues: z
      .array(
        z
          .object({
            path: z
              .string()
              .regex(
                /^(?:\(value\)|[a-z0-9_]{1,63}(?:\.[a-z0-9_]{1,63}){0,9})$/,
              ),
            code: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
          })
          .strict(),
      )
      .max(20),
  })
  .strict()
  .refine((sent) => (sent.state === "valid") === (sent.value !== null), {
    path: ["value"],
    message: "Only a valid receipt has a value",
  });
