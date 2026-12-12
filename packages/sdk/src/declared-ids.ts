// The ids people know their rules and gates by, from the compiled ones.
import type { CompiledRule } from "./rules-file.ts";

/**
 * The declared id of each compiled rule and gate that has another: an entry
 * on a command prefix or a list compiles to several (`<id>-args`, or a hash
 * of the item), and people know it by the id they wrote.
 */
export const declaredIds = ({
  rules,
  gates,
}: {
  rules: CompiledRule[];
  gates: CompiledRule[];
}): ReadonlyMap<string, string> =>
  new Map(
    [...rules, ...gates].flatMap(({ id, declared }) =>
      declared ? [[id, declared] as const] : [],
    ),
  );
