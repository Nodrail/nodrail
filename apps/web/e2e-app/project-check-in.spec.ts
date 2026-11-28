import { expect, test } from "@playwright/test";
import { connectedProject } from "./project";

test("the generated check finds a redacted decision from the installed project hook", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const { base, hook, close } = await connectedProject(page, "Check-in");
  try {
    await page.goto(`${base}/agents/connect`);
    const command = await page.getByLabel("Check-in command").innerText();
    expect(command).toMatch(/^echo nodrail-check-[a-f0-9]{16}$/);

    await page.getByRole("link", { name: "Activity for this check" }).click();
    await expect(page).toHaveURL(
      (url) => url.searchParams.get("check_token") === command.slice(5),
    );
    const waiting = page.getByText("Waiting for the first check to arrive.");
    await expect(waiting).toBeVisible();
    await hook("echo unrelated-check");
    expect(await hook(command)).toContain('"permissionDecision":"deny"');
    const filtered = page.url();
    const decisions = page.locator("[data-slot=data-table] tbody tr");
    await expect(decisions).toHaveCount(1, { timeout: 15_000 });
    await expect(waiting).toBeHidden();
    await expect(decisions.first()).toContainText("redacted");
    await expect(decisions.first()).toContainText("marketing");
    await expect(decisions.first()).not.toContainText(command);

    await page.goto(`${base}/agents/support/settings`);
    await page.getByRole("button", { name: "Pause", exact: true }).click();
    const pause = page.getByRole("dialog");
    await expect(pause).toContainText("the main session runs as marketing");
    await pause.getByRole("button", { name: "Pause agent" }).click();
    await expect(pause).toBeHidden();
    expect(await hook("git status")).toBe("");
    expect(await hook("git status", { agent_id: "unnamed" })).toContain(
      "Access for support is paused",
    );
    expect(
      await hook("git status", { agent_id: "known", agent_type: "support" }),
    ).toContain("Access for support is paused");
    await page.goto(`${base}/activity`);
    await expect(async () => {
      await page.reload();
      await expect(
        decisions.filter({ hasText: "Denied: support paused" }),
      ).toHaveCount(2, { timeout: 1000 });
    }).toPass({ timeout: 15_000 });
    const denial = decisions
      .filter({ hasText: "Denied: support paused" })
      .first();
    await expect(denial).toContainText("redacted");
    await denial.getByRole("button", { name: /actions/i }).click();
    await page
      .getByRole("menuitem", { name: "Open run session:check-in" })
      .click();
    await expect(
      page
        .getByRole("list", { name: "Run timeline" })
        .getByText("Denied: support paused"),
    ).toHaveCount(2);
    await page.goto(filtered);
    await expect(decisions.filter({ hasText: "redacted" })).toHaveCount(1);
  } finally {
    close();
  }
});
