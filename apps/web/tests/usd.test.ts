import { describe, expect, test } from "vitest";
import { addUsd, divideUsd, sumUsd, usdDecimal, usdUnits } from "@/lib/usd";

describe("USD as decimals", () => {
  test("adds exactly, at numeric(20,10)'s scale", () => {
    expect(addUsd("0.1", "0.2")).toBe("0.3");
    expect(addUsd("0.0425000000", "0.0075")).toBe("0.05");
    expect(addUsd(null, "1")).toBe("1");
    expect(addUsd(null, null)).toBeNull();
    expect(sumUsd(["0.0000000001", null, "12345678901.5"])).toBe(
      "12345678901.5000000001",
    );
    expect(sumUsd([])).toBeNull();
  });

  test("units and back, written plainly", () => {
    expect(usdUnits("1.5")).toBe(15_000_000_000n);
    expect(usdDecimal(15_000_000_000n)).toBe("1.5");
    expect(usdDecimal(0n)).toBe("0");
  });

  test("refuses what isn't a decimal rather than guessing", () => {
    for (const value of ["", "-1", "1e-7", "abc", "1."])
      expect(() => usdUnits(value)).toThrow(RangeError);
  });

  test("shares a cost out exactly, rounding half up at 1e-10", () => {
    expect(divideUsd("3", 2)).toBe("1.5");
    expect(divideUsd("1", 3)).toBe("0.3333333333");
    expect(divideUsd("2", 3)).toBe("0.6666666667");
    expect(divideUsd("0.0000000001", 2)).toBe("0.0000000001");
    expect(divideUsd("0", 4)).toBe("0");
    expect(divideUsd(null, 2)).toBeNull();
    expect(divideUsd("1", 0)).toBeNull();
    expect(divideUsd("1", 1.5)).toBeNull();
  });
});
