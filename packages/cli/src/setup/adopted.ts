import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { CliError } from "../io.ts";

/**
 * What `nodrail import` took over from the person's own host setup: each
 * host file nodrail.yaml now describes, with the hash it had and a copy of
 * it, and each `.mcp.json` server entry as it was. `apply` may replace a
 * file or entry only while it is still exactly that; `destroy` puts the
 * copy back. Everything else the person had stays theirs.
 */
export const ADOPTED_FILE = ".nodrail/adopted.json";
/** Where the copies are kept, by the path each came from. */
export const ADOPTED_DIR = ".nodrail/adopted";

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

const adoptedShape = z
  .object({
    adopted: z.literal(1),
    /**
     * Each host file taken over, by project path: its hash then, and the
     * link's target when it was a link, which destroy puts back.
     */
    files: z
      .record(
        z.string(),
        z
          .object({ sha256, link: z.string().min(1).max(4096).optional() })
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

export const adoptedText = (adopted: Adopted) =>
  `${JSON.stringify(adopted, null, 2)}\n`;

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
    if (readlinkSync(join(root, path)) !== target) return null;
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
