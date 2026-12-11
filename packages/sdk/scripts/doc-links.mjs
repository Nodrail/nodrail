// Links in a package's Markdown that work once it is installed. In the
// repository a doc links its neighbours by relative path, across packages
// too (`../../sdk/docs/runs.md`). Installed, only the package's own files
// are there, so `prepack` rewrites each link to a file the tarball doesn't
// ship into a GitHub link pinned to this release's tag, and `postpack`
// puts the files back. `checkPackedLinks` reads an unpacked tarball and
// fails on any relative link that leads nowhere.
//
//   node ../sdk/scripts/doc-links.mjs prepack   (from a package folder)
//   node ../sdk/scripts/doc-links.mjs postpack
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const BLOB = "https://github.com/Nodrail/nodrail/blob";
const BACKUP = ".doc-links-backup";

// `](target)` and `[name]: target`; the target ends at a space or `)`.
const INLINE = /(\]\()(<[^>]*>|[^)\s]+)/g;
const REFERENCE = /^(\s*\[[^\]]+\]:\s+)(\S+)/gm;

const posix = (path) => path.split(sep).join("/");
const external = (target) =>
  /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#");

/** Every Markdown file under a folder, skipping dependencies. */
function markdownIn(folder) {
  const found = [];
  for (const name of readdirSync(folder)) {
    if (name === "node_modules" || name === BACKUP) continue;
    const path = join(folder, name);
    if (statSync(path).isDirectory()) found.push(...markdownIn(path));
    else if (name.endsWith(".md")) found.push(path);
  }
  return found;
}

/** Each link target in a Markdown text, with a function to replace them. */
function rewriteLinks(text, replace) {
  const swap = (whole, lead, target) => {
    const bare = target.replace(/^<|>$/g, "");
    if (external(bare)) return whole;
    const next = replace(bare);
    return next === null ? whole : `${lead}${next}`;
  };
  return text.replace(INLINE, swap).replace(REFERENCE, swap);
}

/** Whether a package path is in what `files` ships. */
function shipped(pkg, path) {
  const inside = posix(relative(pkg.folder, path));
  if (inside.startsWith("..")) return false;
  if (inside === "package.json") return true;
  return pkg.files.some(
    (entry) => inside === entry || inside.startsWith(`${entry}/`),
  );
}

function readPackage(folder) {
  const manifest = JSON.parse(
    readFileSync(join(folder, "package.json"), "utf8"),
  );
  return {
    folder,
    name: manifest.name,
    version: manifest.version,
    files: (manifest.files ?? []).map((entry) => entry.replace(/\/$/, "")),
  };
}

/** The shipped Markdown with each link to an unshipped file made absolute. */
export function packedText(pkg, file, text) {
  const tag = `${pkg.name}@${pkg.version}`;
  return rewriteLinks(text, (target) => {
    const [path, anchor] = target.split("#", 2);
    if (!path) return null;
    const resolved = resolve(dirname(file), decodeURI(path));
    if (shipped(pkg, resolved)) return null;
    const inRepo = posix(relative(repo, resolved));
    if (inRepo.startsWith("..") || !existsSync(resolved))
      throw new Error(
        `${posix(relative(repo, file))} links ${target}, which isn't in the repository.`,
      );
    return `${BLOB}/${tag}/${inRepo}${anchor === undefined ? "" : `#${anchor}`}`;
  });
}

function prepack(folder) {
  const pkg = readPackage(folder);
  const backup = join(folder, BACKUP);
  if (existsSync(backup))
    throw new Error(`${backup} is left from a pack that failed: run postpack.`);
  // Every link is resolved before any file changes, so a bad one leaves
  // the folder as it was.
  const changes = markdownIn(folder)
    .filter((file) => shipped(pkg, file))
    .map((file) => {
      const text = readFileSync(file, "utf8");
      return { file, text, packed: packedText(pkg, file, text) };
    })
    .filter(({ text, packed }) => packed !== text);
  for (const { file, text, packed } of changes) {
    const kept = join(backup, relative(folder, file));
    mkdirSync(dirname(kept), { recursive: true });
    writeFileSync(kept, text);
    writeFileSync(file, packed);
  }
}

function postpack(folder) {
  const backup = join(folder, BACKUP);
  if (!existsSync(backup)) return;
  for (const kept of markdownIn(backup))
    renameSync(kept, join(folder, relative(backup, kept)));
  rmSync(backup, { recursive: true, force: true });
}

/**
 * Every relative link in an unpacked package's Markdown, checked: it must
 * name a file the package ships. Returns the broken ones.
 */
export function checkPackedLinks(unpacked) {
  const broken = [];
  for (const file of markdownIn(unpacked)) {
    const text = readFileSync(file, "utf8");
    rewriteLinks(text, (target) => {
      const [path] = target.split("#", 1);
      if (path && !existsSync(resolve(dirname(file), decodeURI(path))))
        broken.push(`${posix(relative(unpacked, file))}: ${target}`);
      return null;
    });
  }
  return broken;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [step] = process.argv.slice(2);
  if (step === "prepack") prepack(process.cwd());
  else if (step === "postpack") postpack(process.cwd());
  else {
    console.error("Usage: doc-links.mjs prepack | postpack");
    process.exitCode = 2;
  }
}
