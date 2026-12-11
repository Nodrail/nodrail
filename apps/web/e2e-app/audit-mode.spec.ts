import { expect, test } from "@playwright/test";
import { connectedProject } from "./project";

// Audit mode against a live server: `nodrail connect <url> --watch` lets a
// call the policy denies go ahead, the server shows it as Would deny, and
// the machine's ledger answers `nodrail runs audit`.
test("a watched project lets a denied call go ahead, and both sides record it", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const { base, hook, nodrail, close } = await connectedProject(page, "Audit");
  try {
    await page.goto(`${base}/agents/connect`);
    const connect = await page.getByLabel("Connect command").innerText();
    const command = await page.getByLabel("Check-in command").innerText();
    // Enforcing, the check-in command is denied: no rule allows it.
    expect(await hook(command)).toContain('"permissionDecision":"deny"');

    await nodrail([...connect.split(" ").slice(1), "--watch"]);
    await nodrail(["apply", "--runtime", "claude-code", "--yes"]);
    // Watched, it goes ahead and the hook says nothing.
    expect(await hook(command)).toBe("");

    const audit = JSON.parse(
      (await nodrail(["runs", "audit", "--json"])).stdout,
    );
    expect(audit).toMatchObject({ source: "local", total: 1 });
    expect(audit.groups[0]).toMatchObject({
      rule: null,
      reason: "unmatched",
      calls: 1,
    });
    const plan = await nodrail(["plan", "--runtime", "claude-code"]);
    expect(plan.stdout).toContain(
      "Audit: 1 call would have been denied in the last 7 days",
    );
    await expect(
      nodrail(["plan", "--runtime", "claude-code", "--require-active"]),
    ).rejects.toThrow(/watch mode/);

    await page.goto(`${base}/activity`);
    const decisions = page.locator("[data-slot=data-table] tbody tr");
    await expect(async () => {
      await page.reload();
      await expect(decisions.filter({ hasText: "Would deny" })).toHaveCount(1, {
        timeout: 1000,
      });
    }).toPass({ timeout: 15_000 });
  } finally {
    close();
  }
});
