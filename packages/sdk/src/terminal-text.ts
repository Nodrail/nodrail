/** C0 and C1 control characters, and DEL: what a terminal acts on. */
const isControl = (code: number) =>
  code < 0x20 || (code >= 0x7f && code <= 0x9f);

const escapeControls = (text: string, keep: ReadonlySet<string>) =>
  Array.from(text, (character) =>
    isControl(character.charCodeAt(0)) && !keep.has(character)
      ? `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`
      : character,
  ).join("");

/**
 * Text from the server or a run ledger as plain characters. Agents choose
 * resource, file and branch names and members choose names, so a control character in them could move the cursor
 * or rewrite what a terminal or a prompt shows before someone decides.
 */
export const visible = (text: string) => escapeControls(text, new Set());

/** As `visible`, keeping line breaks and tabs, for text laid out in lines. */
export const visibleLines = (text: string) =>
  escapeControls(text, new Set(["\n", "\t"]));
