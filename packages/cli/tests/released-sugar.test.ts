// Released surfaces are sugar (see packages/sdk/tests/released-sugar.test.ts):
// every nodrail.yaml the CLI's docs and examples show, and those @nodrail/cli
// 0.10.0 showed (tests/fixtures/released), plans to the same effective
// policy, lock digests and decisions on sample steps and runs.
//
// NODRAIL_SUGAR_UPDATE=1 rewrites the expected answers; only ever from code
// that is known to behave as released. NODRAIL_RELEASED_TREE=<dir> rewrites
// the released sources from a `git archive @nodrail/cli@0.10.0` tree.
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { parse, stringify } from "yaml";
import {
  codeBlocks,
  decisions,
  digests,
  filesUnder,
  sha,
} from "../../sdk/tests/support/sugar.ts";
import { planProject, readProject } from "../src/project/project.ts";

type Source = { name: string; text: string };

const repo = join(import.meta.dirname, "../../..");
const released = join(import.meta.dirname, "fixtures/released");
const expectedFile = join(released, "sugar-conformance.json");
const releasedFile = join(released, "manifests-0.10.0.json");
const EXAMPLES = "packages/cli/examples";

/** Every nodrail.yaml a page shows: a YAML mapping, not a rules list. */
function collect(root: string): Source[] {
  const pages = [
    "README.md",
    "packages/cli/README.md",
    ...filesUnder(root, "packages/cli/docs", /\.md$/),
  ].filter((page) => existsSync(join(root, page)));
  return pages.flatMap((page) =>
    codeBlocks(readFileSync(join(root, page), "utf8")).flatMap(
      ({ info, body, index }) => {
        if (info !== "yaml") return [];
        try {
          const doc: unknown = parse(body);
          return doc && typeof doc === "object" && !Array.isArray(doc)
            ? [{ name: `${page}#${index}`, text: body }]
            : [];
        } catch {
          return [];
        }
      },
    ),
  );
}

function answer(root: string) {
  try {
    const { manifest, lock } = readProject(root);
    const plan = planProject({ root, manifest: manifest!, previous: lock });
    const document = plan.effective?.document;
    return {
      effective: plan.effective ? sha(plan.effective.text) : null,
      lock: digests(plan.lock),
      ...(document
        ? { document: sha(document), decisions: decisions(document) }
        : {}),
    };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

/** A copy of an example, to plan in. */
function example(name: string) {
  const root = mkdtempSync(join(tmpdir(), "nodrail-sugar-"));
  cpSync(join(repo, EXAMPLES, name), root, { recursive: true });
  return root;
}

/**
 * A page's manifest in a folder of its own; a fragment (no `kind`) added
 * to the support-desk example's manifest, as the pages say to add it.
 */
function inFolder(text: string) {
  const fragment = parse(text) as Record<string, unknown>;
  if ("kind" in fragment) {
    const root = mkdtempSync(join(tmpdir(), "nodrail-sugar-"));
    writeFileSync(join(root, "nodrail.yaml"), text);
    return root;
  }
  const root = example("support-desk");
  const manifest = parse(readFileSync(join(root, "nodrail.yaml"), "utf8"));
  writeFileSync(
    join(root, "nodrail.yaml"),
    stringify({ ...manifest, ...fragment }),
  );
  return root;
}

test("every nodrail.yaml shown, now and in 0.10.0, plans and decides as released", () => {
  if (process.env.NODRAIL_RELEASED_TREE) {
    const now = new Set(collect(repo).map((source) => source.text));
    const kept = collect(process.env.NODRAIL_RELEASED_TREE).filter(
      (source) => !now.has(source.text),
    );
    writeFileSync(releasedFile, `${JSON.stringify(kept, null, 1)}\n`);
  }
  const releasedSources = (
    JSON.parse(readFileSync(releasedFile, "utf8")) as Source[]
  ).map((source) => ({ ...source, name: `0.10.0:${source.name}` }));
  const actual: Record<string, unknown> = {};
  for (const source of [...collect(repo), ...releasedSources])
    actual[source.name] = answer(inFolder(source.text));
  actual[`${EXAMPLES}/support-desk`] = answer(example("support-desk"));
  if (process.env.NODRAIL_SUGAR_UPDATE)
    writeFileSync(expectedFile, `${JSON.stringify(actual, null, 1)}\n`);
  const expected = JSON.parse(readFileSync(expectedFile, "utf8")) as Record<
    string,
    { effective?: string }
  >;
  for (const [name, pinned] of Object.entries(expected))
    expect(actual[name], name).toEqual(pinned);
  // Real plans are pinned, not only refusals.
  const planned = Object.values(expected).filter((each) => each.effective);
  expect(planned.length).toBeGreaterThan(8);
});
