import { execFile } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, type Page } from "@playwright/test";
import { server, shell } from "./hook";
import { startWorkspace, workspacePage } from "./helpers";

const exec = promisify(execFile);
const cli = resolve("../../packages/cli/dist/nodrail.mjs");

export type ConnectedProject = Awaited<ReturnType<typeof connectedProject>>;

/**
 * A new workspace and, in a home folder of its own, the support-desk
 * example project connected to it and applied for Claude Code with the
 * built CLI, as the connect page tells a person to. `close` removes the
 * folder.
 */
export async function connectedProject(page: Page, label: string) {
  const workspace = await startWorkspace(page, `${label} ${Date.now()}`);
  const { base } = workspace;
  await page.goto(workspacePage(base, "account/tokens"));
  await page.getByRole("button", { name: "Create token" }).click();
  const tokenDialog = page.getByRole("dialog", { name: "Create an API token" });
  await tokenDialog.getByLabel("Name").fill("Project test");
  await tokenDialog.getByRole("checkbox", { name: /publish/i }).check();
  await tokenDialog.getByRole("button", { name: "Create token" }).click();
  const token = await page.getByLabel("API token", { exact: true }).innerText();

  const home = mkdtempSync(join(tmpdir(), "nodrail-project-"));
  const close = () => rmSync(home, { recursive: true, force: true });
  try {
    const bin = join(home, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "claude"),
      "#!/bin/sh\necho '2.1.328 (Claude Code)'\n",
      { mode: 0o700 },
    );
    const env = { HOME: home, PATH: `${bin}:${process.env.PATH}` };
    const desk = join(home, "desk");
    /** The built CLI, run in the project as a person would. */
    const nodrail = (args: string[], input?: string) => {
      const running = exec("node", [cli, ...args], { cwd: desk, env });
      running.child.stdin?.end(input);
      return running;
    };
    await exec("node", [cli, "example", "support-desk", "./desk"], {
      cwd: home,
      env,
    });
    await nodrail(["login", "--url", server, "--token-stdin"], `${token}\n`);

    await page.goto(`${base}/agents/connect`);
    const connect = await page.getByLabel("Connect command").innerText();
    await expect(
      page.getByLabel("Create and connect the example project"),
    ).toHaveText(`nodrail example support-desk ./desk && cd desk\n${connect}`);
    await nodrail(connect.split(" ").slice(1));
    await nodrail([
      "apply",
      "--runtime",
      "claude-code",
      "--yes",
      "--usage-telemetry",
    ]);

    const settings = JSON.parse(
      readFileSync(join(desk, ".claude/settings.json"), "utf8"),
    ) as {
      hooks: { PreToolUse: { hooks: { command: string }[] }[] };
      env?: Record<string, string>;
    };
    // The person's own Claude Code settings, in this home of the test's.
    const userSettings = JSON.parse(
      readFileSync(join(home, ".claude/settings.json"), "utf8"),
    ) as { env: Record<string, string>; otelHeadersHelper: string };
    const installed = settings.hooks.PreToolUse[0].hooks[0].command;
    /** The installed PreToolUse hook, as Claude Code runs it: its answer. */
    const hook = async (
      text: string,
      metadata: object = {},
      extra: Record<string, string> = {},
    ) => {
      const call = exec("/bin/sh", ["-c", installed], {
        cwd: desk,
        env: { ...env, CLAUDE_PROJECT_DIR: desk, ...extra },
      });
      call.child.stdin?.end(
        JSON.stringify({
          ...shell(text),
          cwd: desk,
          session_id: "check-in",
          ...metadata,
        }),
      );
      return (await call).stdout;
    };
    return {
      ...workspace,
      desk,
      env,
      settings,
      userSettings,
      nodrail,
      hook,
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
