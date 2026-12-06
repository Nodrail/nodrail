// Which dispatches a host can't count, and whether that's the host's doing.
import { expect, test } from "vitest";
import { dispatchStart } from "../src/host-dispatch.ts";

const pre = (tool_name: string) => ({
  hook_event_name: "PreToolUse",
  tool_name,
  tool_input: {},
});

test.each([
  // Codex never reports a dispatch's end: a limit there only warns.
  ["codex", "spawn_agent", true],
  ["copilot", "Agent", true],
  // Claude Code counts its Agent calls, so another tool there is refused,
  // never waved through as the host's.
  ["claude-code", "spawn_agent", false],
  ["claude-code", "collaborationspawn_agent", false],
])("on %s, %s is uncounted, the host's: %s", (host, tool, foreign) => {
  const start = dispatchStart(pre(tool), host);
  expect(start).toMatchObject({ unsupported: expect.any(String) });
  expect(start && "host" in start).toBe(foreign);
});
