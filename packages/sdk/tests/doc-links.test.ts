// Doc links that work from the installed package: prepack makes a link to
// a file the tarball doesn't ship absolute, pinned to the release's tag,
// and the pack check fails on a relative link that leads nowhere.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
// @ts-expect-error: a build script, plain JavaScript
import { checkPackedLinks, packedText } from "../scripts/doc-links.mjs";

const sdk = resolve(import.meta.dirname, "..");
const pkg = {
  folder: sdk,
  name: "@nodrail/sdk",
  version: "9.9.9",
  files: ["dist", "docs", "README.md"],
};
const doc = join(sdk, "docs", "rules.md");

describe("doc links in the packed package", () => {
  test("a link to another package's doc is pinned to this release's tag", () => {
    expect(
      packedText(pkg, doc, "See [budgets](../../cli/docs/budgets.md#limits)."),
    ).toBe(
      "See [budgets](https://github.com/Nodrail/nodrail/blob/@nodrail/sdk@9.9.9/packages/cli/docs/budgets.md#limits).",
    );
  });

  test("links to shipped files, anchors and sites stay as written", () => {
    const text =
      "[runs](runs.md#receipts) [here](#top) [site](https://nodrail.com/docs) [readme](../README.md)";
    expect(packedText(pkg, doc, text)).toBe(text);
  });

  test("a file the package doesn't ship, such as a test fixture, is pinned too", () => {
    expect(
      packedText(pkg, doc, "[cases](../tests/doc-links.test.ts)"),
    ).toContain("blob/@nodrail/sdk@9.9.9/packages/sdk/tests/doc-links.test.ts");
  });

  test("a link to nothing in the repository stops the pack", () => {
    expect(() => packedText(pkg, doc, "[gone](../../nowhere.md)")).toThrow(
      "isn't in the repository",
    );
  });

  test("the pack check names each relative link that leads nowhere", () => {
    const unpacked = mkdtempSync(join(tmpdir(), "nodrail-links-"));
    mkdirSync(join(unpacked, "docs"));
    writeFileSync(join(unpacked, "docs", "a.md"), "[b](b.md) [c](../c.md#x)\n");
    writeFileSync(join(unpacked, "docs", "b.md"), "[site](https://x.test)\n");
    expect(checkPackedLinks(unpacked)).toEqual(["docs/a.md: ../c.md#x"]);
  });
});
