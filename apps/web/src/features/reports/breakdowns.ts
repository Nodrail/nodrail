import { breakdownKey } from "@/contracts/v1/keys";

const BUILT_IN: Record<string, string> = {
  agent: "By agent",
  person: "By person",
  project: "By repo",
  model: "By model",
};

/** A breakdown's heading: a built-in one's, or a declared key's name. */
export const breakdownHeading = (by: string) =>
  BUILT_IN[by] ?? `By ${breakdownKey(by) ?? by}`;
