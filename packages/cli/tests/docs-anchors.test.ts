// Every `#anchor` a page of the docs links to is a heading of the page it
// names, under both slug rules it is read with: GitHub's (lower case,
// punctuation but `-` and `_` dropped, spaces to `-`) and the site's,
// which also turns `_` into `-`. A heading such as "runs_on: command"
// slugs differently in each, so a link to it breaks in one of them. And
// every relative link points at a file that exists.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { describe, expect, test } from "vitest";

const packages = join(import.meta.dirname, "../..");
const folders = ["cli/docs", "cli/docs/objects", "sdk/docs"].map((folder) =>
  join(packages, folder),
);
const pages = folders.flatMap((folder) =>
  readdirSync(folder)
    .filter((file) => file.endsWith(".md"))
    .map((file) => join(folder, file)),
);

const github = (heading: string) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");
const site = (heading: string) => github(heading).replace(/_/g, "-");

/** A page without its fenced code, where `#` lines aren't headings. */
function prose(text: string) {
  const kept: string[] = [];
  let fence: string | null = null;
  for (const line of text.split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence === null && marker) fence = marker;
    else if (
      fence !== null &&
      marker &&
      marker[0] === fence[0] &&
      marker.length >= fence.length &&
      line.trim() === marker
    )
      fence = null;
    else if (fence === null) kept.push(line);
  }
  return kept.join("\n");
}

/** Each heading's slug under one rule, numbered as both number repeats. */
function slugs(text: string, rule: (heading: string) => string) {
  const seen = new Map<string, number>();
  const out = new Set<string>();
  for (const [, heading = ""] of prose(text).matchAll(/^#{1,6} (.+)$/gm)) {
    const slug = rule(heading.replace(/`/g, ""));
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    out.add(count === 0 ? slug : `${slug}-${count}`);
  }
  return out;
}

describe.each(pages.map((page) => [relative(packages, page), page]))(
  "%s",
  (_name, page) => {
    test("each anchor it links to is a heading, on GitHub and on the site", () => {
      const text = prose(readFileSync(page, "utf8"));
      const broken: string[] = [];
      for (const [, file = "", anchor = ""] of text.matchAll(
        /\]\((?!https?:|mailto:)([^)#\s]*)#([^)\s]+)\)/g,
      )) {
        const target = file ? resolve(dirname(page), file) : page;
        if (!target.endsWith(".md") || !pages.includes(target)) continue;
        const headings = readFileSync(target, "utf8");
        if (
          !slugs(headings, github).has(anchor) ||
          !slugs(headings, site).has(anchor)
        )
          broken.push(`${file || basename(page)}#${anchor}`);
      }
      expect(broken).toEqual([]);
    });

    test("each relative link points at a file that exists", () => {
      const text = prose(readFileSync(page, "utf8"));
      const missing = [...text.matchAll(/\]\((?!https?:|mailto:|#)([^)#\s]+)/g)]
        .map(([, file = ""]) => file)
        .filter((file) => !existsSync(resolve(dirname(page), file)));
      expect(missing).toEqual([]);
    });
  },
);
