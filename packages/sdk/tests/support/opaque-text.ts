/**
 * The text, built when the test runs rather than written as a literal: for
 * expressions a test hands the key grammar to refuse, never to compile, so
 * static analysis doesn't take them for expressions the code runs.
 */
export const opaque = (text: string) => Array.from(text).join("");
