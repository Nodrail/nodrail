// The keys a merged PR's head branch gives, read here, in CI, with the
// repository's own declarations: the control plane never runs a team's
// expressions. Only keys declared `share: cloud` are sent; a project that
// declares none sends no keys.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { keysField, keysFromBranch, type KeyDeclarations } from "@nodrail/sdk";
import { parse } from "yaml";

/**
 * The keys nodrail.yaml at `root` declares, or none when it has no file or
 * no `keys:`. A declaration that doesn't check is told and sends no keys,
 * as the policy it would compile into couldn't be locked either.
 */
export function declaredKeys(
  root: string,
  warn: (text: string) => void,
): KeyDeclarations {
  const file = join(root, "nodrail.yaml");
  if (!existsSync(file)) return {};
  let manifest: unknown;
  try {
    manifest = parse(readFileSync(file, "utf8"));
  } catch {
    warn(
      "nodrail: nodrail.yaml isn't YAML; PR outcomes are sent without keys.",
    );
    return {};
  }
  const keys = (manifest as { keys?: unknown } | null)?.keys;
  if (keys === undefined) return {};
  const checked = keysField.safeParse(keys);
  if (checked.success) return checked.data;
  warn(
    `nodrail: keys: in nodrail.yaml doesn't check (${checked.error.issues[0]?.message ?? "invalid"}); PR outcomes are sent without keys.`,
  );
  return {};
}

/** The shared keys a head branch gives, when it gives any. */
export function branchKeys(declared: KeyDeclarations, branch: string) {
  const keys = keysFromBranch(declared, branch);
  return Object.keys(keys).length ? keys : undefined;
}
