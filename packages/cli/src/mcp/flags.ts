import { parseArgs } from "node:util";
import { UsageError } from "../io.ts";

/**
 * `nodrail mcp`'s flags, strictly: no other flag and no argument. Apart
 * from the server, so checking a documented command line doesn't load the
 * MCP SDK.
 */
export function readFlags(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "allow-publish": { type: "boolean" },
      "client-confirms": { type: "boolean" },
      "allow-checks": { type: "boolean" },
      environment: { type: "string" },
      url: { type: "string" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
    strict: true,
  });
  return values;
}

/** `nodrail mcp …` as a documented command line: its flags, or why not. */
export function checkMcpCommand(argv: string[]) {
  try {
    readFlags(argv);
  } catch (error) {
    throw new UsageError(`nodrail mcp: ${(error as Error).message}`);
  }
}
