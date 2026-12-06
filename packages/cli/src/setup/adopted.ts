import {
  accessSync,
  constants,
  lstatSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { linkForm, linkText, regularFile } from "../import/sources.ts";
import { dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { CliError } from "../io.ts";

/**
 * What `nodrail import` took over from the person's own host setup: each
 * host file nodrail.yaml now describes, with the hash it had and a copy of
 * it, and each `.mcp.json` server entry as it was. `apply` may replace a
 * file or entry only while it is still exactly that; `destroy` puts the
 * copy back and keeps the record, so a later `apply` sets it up again.
 * Everything else the person had stays theirs.
 */
export const ADOPTED_FILE = ".nodrail/adopted.json";
/** Where the copies are kept, by the path each came from. */
export const ADOPTED_DIR = ".nodrail/adopted";

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

const adoptedShape = z
  .object({
    /**
     * 1, or 2 once any file is a link leading outside the project, which
     * a nodrail that knows only 1 must not take for one inside it.
     */
    adopted: z.union([z.literal(1), z.literal(2)]),
    /**
     * Each host file taken over, by project path: its hash then, and, when
     * it was a link, the link's target as written, which destroy puts back,
     * and, when it leads outside the project, the real path it led to from
     * the project's real folder: the only file apply may write through it.
     */
    files: z
      .record(
        z.string(),
        z
          .object({
            sha256,
            link: z.string().min(1).max(4096).optional(),
            real: z.string().min(1).max(4096).optional(),
          })
          .strict(),
      )
      .default({}),
    /** Each `.mcp.json` server entry taken over, as it was. */
    mcpServers: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();
export type Adopted = z.infer<typeof adoptedShape>;

export const noAdoption = (): Adopted => ({
  adopted: 1,
  files: {},
  mcpServers: {},
});

/** The copy of an adopted file, as a project path. */
export const adoptedCopy = (path: string) => `${ADOPTED_DIR}/${path}`;

export function readAdopted(root: string): Adopted {
  let text: string;
  try {
    text = readFileSync(join(root, ADOPTED_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return noAdoption();
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  const version = (value as { adopted?: unknown } | undefined)?.adopted;
  if (typeof version === "number" && version > ADOPTED_VERSION)
    throw new CliError(
      `${ADOPTED_FILE} was written by a newer nodrail (version ${version}). Upgrade nodrail to use it.`,
    );
  const parsed = adoptedShape.safeParse(value);
  if (!parsed.success)
    throw new CliError(
      `${ADOPTED_FILE} is damaged. Restore it from git, or remove it to treat the imported files as yours again.`,
    );
  return parsed.data;
}

/** Whether a value is the server entry import took over, as it was. */
export const sameEntry = (a: unknown, b: unknown) =>
  JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
  );
}

/**
 * Why apply leaves out what import took over and the person removed while
 * nodrail had none of it (before the first apply, or after destroy): the
 * removal is theirs, so apply refuses to write it back on its own.
 */
export const removedSince = (what: string) =>
  `${what} was taken over by nodrail import and removed since, so apply doesn't put it back: take its entry out of ${ADOPTED_FILE} to have apply write it, or restore it`;

/** What destroy says it kept of an import, and how to drop it. */
export function adoptionNotes(root: string) {
  const { files, mcpServers } = readAdopted(root);
  const kept = [
    ...Object.keys(files),
    ...Object.keys(mcpServers).map((name) => `the .mcp.json server ${name}`),
  ];
  return kept.length > 0
    ? [
        `Kept: ${ADOPTED_FILE} and the copies in ${ADOPTED_DIR}, what nodrail import took over (${kept.join(", ")}), so a later apply sets it up again. Remove both to make those yours: apply then leaves them as they are.`,
      ]
    : [];
}

/** The newest `.nodrail/adopted.json` this nodrail reads. */
const ADOPTED_VERSION = 2;

/** The record as written: version 2 only when a link leads out. */
export const adoptedText = (adopted: Adopted) =>
  `${JSON.stringify(
    {
      ...adopted,
      adopted: Object.values(adopted.files).some((file) => file.real) ? 2 : 1,
    },
    null,
    2,
  )}\n`;

/**
 * The target of a link `nodrail import` took over at `path`, while it is
 * still that link and the folders above it aren't links: apply may then
 * replace the link itself, never writing through it. Null otherwise.
 */
export function adoptedLink(root: string, path: string, adopted: Adopted) {
  const target = adopted.files[path]?.link;
  if (target === undefined) return null;
  try {
    if (!lstatSync(join(root, path)).isSymbolicLink()) return null;
    if (linkText(join(root, path)) !== linkForm(target)) return null;
    const parent = dirname(path);
    const base = realpathSync(root);
    if (
      parent !== "." &&
      realpathSync(join(root, parent)) !== join(base, parent)
    )
      return null;
  } catch {
    return null;
  }
  return target;
}

/** A real path from the project's real folder, `/`-separated. */
export const fromProject = (root: string, real: string) =>
  relative(realpathSync(root), real).split(sep).join("/");

/** Whether a path from the project's real folder leads out of it. */
export const leadsOut = (real: string | undefined) =>
  real !== undefined &&
  (real === ".." || real.startsWith("../") || isAbsolute(real));

/**
 * How apply writes a host file at an adopted link, under `links:`. `replace`
 * puts nodrail's file where the link is. With `write-through`, apply writes
 * through the link to the file it led to at import (`through`, from the
 * project's real folder), only while it still leads there and that file is
 * outside the project, of the link's own kind. A link inside the project is
 * replaced: what it leads to may be a file nodrail.yaml reads. Anything else
 * is a conflict, said whole.
 */
export function linkWrite(
  root: string,
  path: string,
  adopted: Adopted,
  links: "replace" | "write-through",
): { replace: true } | { through: string } | { conflict: string } {
  const real = adopted.files[path]?.real;
  if (real === undefined || !leadsOut(real)) return { replace: true };
  if (links === "replace")
    return wroteThrough(root, path)
      ? {
          conflict: `nodrail wrote through your link to ${real}, and replacing the link would leave that file as nodrail wrote it. Keep links: write-through, or run nodrail destroy first`,
        }
      : { replace: true };
  let now: string;
  try {
    now = fromProject(root, realpathSync(join(root, path)));
  } catch {
    return { conflict: `your link to ${real} leads where nothing is now` };
  }
  if (now !== real)
    return {
      conflict: `your link now leads to ${now}, not to ${real} as when imported; nodrail writes through it only to that file. Point the link back, or import again with --force to take it over`,
    };
  const file = realpathSync(join(root, path));
  if (!regularFile(file) || extname(now) !== extname(path))
    return {
      conflict: `your link leads to ${real}, which isn't a regular ${extname(path) || "plain"} file`,
    };
  try {
    accessSync(file, constants.W_OK);
  } catch {
    return {
      conflict: `${real}, where your link leads, isn't writable by you, so nodrail can't write through the link`,
    };
  }
  return { through: real };
}

/**
 * Whether apply wrote through the link at `path`: it keeps the copy of the
 * file the link leads to, as it was before, only then.
 */
export function wroteThrough(root: string, path: string) {
  try {
    return lstatSync(join(root, adoptedCopy(path))).isFile();
  } catch {
    return false;
  }
}
