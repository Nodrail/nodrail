import { expect, test } from "vitest";
import { CONTROL_PLANE_FEATURES } from "@nodrail/sdk/protocol";
import { PENDING_FEATURES, servedFeatures } from "@/server/features";

// A hook or a publish that finds a name sends what it stands for, so the
// server lists one only once its own file says it does it.
test("the server lists a feature exactly when its file says it is served", () => {
  expect(servedFeatures([])).toEqual([...CONTROL_PLANE_FEATURES]);
  const listed = servedFeatures();
  for (const { name, served } of PENDING_FEATURES)
    expect(listed.includes(name), name).toBe(served);
  expect(
    servedFeatures([
      { name: "a.done", served: true },
      { name: "a.not", served: false },
    ]),
  ).toEqual([...CONTROL_PLANE_FEATURES, "a.done"]);
  expect(new Set(listed).size).toBe(listed.length);
});
