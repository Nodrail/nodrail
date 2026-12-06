// What the Cloud hook makes of Cloud's answer about a receipt: a refusal
// the agent can fix, a contract out of date only the person can fix, and
// a note for the person beside the decision the hook already gave.
import { describe, expect, test } from "vitest";
import {
  refusedReceipt,
  staleNote,
  withNote,
} from "../../src/client/receipt-answers";

const result = (stdout: string) => ({ stdout, stderr: "", exitCode: 0 });

describe("Cloud's answer about a receipt", () => {
  test("a refusal is the agent's to fix; a stale contract is not", () => {
    expect(
      refusedReceipt({ receipt: { state: "invalid", reason: "x: type" } }),
    ).toBe("x: type");
    expect(refusedReceipt({ receipt: { state: "missing" } })).toBe("missing");
    expect(
      refusedReceipt({ receipt: { state: "invalid", stale: true } }),
    ).toBeNull();
    expect(refusedReceipt({ receipt: { state: "valid" } })).toBeNull();
    expect(refusedReceipt({ receipt: null })).toBeNull();
    expect(refusedReceipt(null)).toBeNull();
    expect(staleNote({ receipt: { stale: true } }, "qa")).toContain(
      "nodrail apply",
    );
    expect(staleNote({ receipt: {} }, "qa")).toBeNull();
  });

  test("a note joins the hook's output, and never breaks output it can't read", () => {
    expect(withNote(result(""), null)).toEqual(result(""));
    expect(JSON.parse(withNote(result(""), "hi").stdout)).toEqual({
      systemMessage: "hi",
    });
    expect(
      JSON.parse(withNote(result('{"decision":"allow"}\n'), "hi").stdout),
    ).toEqual({ decision: "allow", systemMessage: "hi" });
    expect(withNote(result("not json"), "hi")).toEqual(result("not json"));
  });
});
