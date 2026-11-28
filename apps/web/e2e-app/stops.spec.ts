// The kill switch, live (M4): a person stops a connected run in the console
// with a reason, its next call is denied through the built hook, and resuming
// lets it go on; an agent paused with a reason shows it on its page.
import { expect, test } from "@playwright/test";
import { connected, expectDenied, expectQuiet, startSubagent } from "./hook";
import { expectAccessible, previewFile, publish } from "./helpers";

const rules = `- required_engine_version: 3

- rule: Start subagents
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow
`;

const session = { session_id: "e2e-stops", cwd: process.cwd() };

const dispatch = (env: Record<string, string>) =>
  startSubagent(session, "helper", "Tidy the notes", env);

test("a person stops a run with a reason, its calls are denied, and resuming lets it go on", async ({
  page,
}) => {
  const { base, env: connection } = await connected(page, "Stops");
  const key = `feat/stops-${Date.now()}`;
  const env = { ...connection, NODRAIL_RUN: key };
  await previewFile(page, base, rules);
  await publish(page);
  expectQuiet(await dispatch(env));

  // Stopped from its row in Activity → Runs, with a reason.
  await page.goto(`${base}/activity?view=runs`);
  const row = page.locator("[data-slot=run-row]").filter({ hasText: key });
  await row.getByRole("button", { name: `Actions for ${key}` }).click();
  await page.getByRole("menuitem", { name: "Stop run" }).click();
  const dialog = page.getByRole("dialog", { name: `Stop ${key}?` });
  await dialog.getByLabel("Reason").fill("wrong branch");
  await dialog.getByRole("button", { name: "Stop run" }).click();
  await expect(dialog).toBeHidden();
  await expect(row).toContainText("Stopped");
  await expect(row.locator("[data-slot=run-stopped]")).toContainText(/^by /);

  // Every call in it is denied now, whatever the rules say.
  expectDenied(await dispatch(env), /This run is stopped in Nodrail/);

  // The run's page says who stopped it and why, and resumes it.
  await row.getByRole("link", { name: key }).click();
  await page.waitForURL(/activity\/runs\/[0-9a-f-]{36}$/);
  const control = page.getByRole("region", {
    name: "Stop or resume this run",
  });
  await expect(control).toContainText("Stopped");
  await expect(control).toContainText(/by .+ · /);
  await expect(control.locator("[data-slot=run-stop-reason]")).toHaveText(
    "wrong branch",
  );
  await expectAccessible(page);
  await control.getByRole("button", { name: "Resume run" }).click();
  const resume = page.getByRole("dialog", { name: `Resume ${key}?` });
  await resume.getByRole("button", { name: "Resume run" }).click();
  await expect(resume).toBeHidden();
  await expect(control).not.toContainText("Stopped");
  await expect(control.getByRole("button", { name: "Stop run" })).toBeVisible();

  expectQuiet(await dispatch(env));
});

test("an agent paused with a reason shows it on its page", async ({ page }) => {
  const { base } = await connected(page, "Pause reason");
  await page.goto(`${base}/agents`);
  await page
    .getByRole("button", { name: "Actions for coder", exact: true })
    .click();
  await page.getByRole("menuitem", { name: /^Pause/ }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Reason").fill("rotating keys");
  await dialog.getByRole("button", { name: "Pause agent" }).click();
  await expect(dialog).toBeHidden();

  await page.goto(`${base}/agents/coder`);
  await expect(page.getByRole("main")).toContainText(/: rotating keys/);
  await expectAccessible(page);
});
