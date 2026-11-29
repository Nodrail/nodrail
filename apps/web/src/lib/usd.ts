/**
 * USD as measured usage carries it: a non-negative decimal string with up
 * to ten places (numeric(20,10)), added and compared exactly, never as
 * floating point, so a sum of costs reads the same on the server and the
 * page.
 */

const PLACES = 10;
const SCALE = 10n ** BigInt(PLACES);
const decimalPattern = /^\d+(\.\d+)?$/;

/** A decimal as whole units of 1e-10. */
export function usdUnits(value: string): bigint {
  if (!decimalPattern.test(value))
    throw new RangeError(`not a USD decimal: ${value}`);
  const [whole = "0", fraction = ""] = value.split(".");
  return (
    BigInt(whole) * SCALE +
    BigInt(fraction.padEnd(PLACES, "0").slice(0, PLACES))
  );
}

/** Units of 1e-10 as a decimal, written plainly ("0.05", not "0.0500000000"). */
export function usdDecimal(units: bigint): string {
  const fraction = (units % SCALE).toString().padStart(PLACES, "0");
  const trimmed = fraction.replace(/0+$/, "");
  return trimmed ? `${units / SCALE}.${trimmed}` : `${units / SCALE}`;
}

/** The sum of two costs; null only when neither was measured. */
export const addUsd = (a: string | null, b: string | null): string | null =>
  a === null && b === null
    ? null
    : usdDecimal(usdUnits(a ?? "0") + usdUnits(b ?? "0"));

/** The sum of costs; null when none was measured. */
export const sumUsd = (values: (string | null)[]): string | null =>
  values.reduce<string | null>(addUsd, null);

/**
 * A cost shared out over `count` (a cost per PR): exact to 1e-10, rounded
 * half up; null when nothing measured a cost or there is nothing to share.
 */
export function divideUsd(value: string | null, count: number): string | null {
  if (value === null || !Number.isSafeInteger(count) || count <= 0) return null;
  const units = usdUnits(value);
  const by = BigInt(count);
  return usdDecimal((units * 2n + by) / (2n * by));
}
