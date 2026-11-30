import { createHash, randomBytes } from "node:crypto";
import {
  expect,
  test,
  type APIRequestContext,
  type Page,
} from "@playwright/test";
import { clientIpHeader } from "./environment";
import { setAuthSource, signIn } from "./helpers";

/** The CLI's side of a browser login: a fresh verifier and its challenge. */
function cliRequest(request: APIRequestContext, origin: string) {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("hex");
  const post = (endpoint: string, data: object) =>
    request.post(`/api/v1/cli/login/${endpoint}`, {
      data: { origin, ...data },
      headers: { [clientIpHeader]: `fd00:c11::${challenge.slice(0, 4)}` },
    });
  return { verifier, challenge, post };
}

test("a person confirms a CLI login in the browser and the CLI gets its session", async ({
  page,
  request,
  baseURL,
}) => {
  const cli = cliRequest(request, baseURL!);
  expect((await cli.post("start", { challenge: cli.challenge })).ok()).toBe(
    true,
  );

  // Signed out, the approve page sends the person through sign-in and back.
  // The confirm runs on its own page with no extra request headers: a page
  // with extra headers is intercepted, and that rewrites the Origin a real
  // browser sends.
  const approve = `/api/v1/cli/login/approve/${cli.challenge}`;
  const browser = await page.context().newPage();
  await browser.goto(approve);
  await expect(browser).toHaveURL(/\/login/);
  await setAuthSource(page);
  await signIn(page);
  await browser.goto(approve);
  await expect(browser.getByText(cli.challenge.slice(0, 8))).toBeVisible();

  const exchange = async () =>
    (await cli.post("exchange", { verifier: cli.verifier })).json();
  expect(await exchange()).toEqual({ pending: true });

  // A real browser posts the form itself, with whatever Origin it sends.
  await browser.getByRole("button", { name: "Confirm CLI sign-in" }).click();
  await expect(
    browser.getByRole("heading", { name: "CLI sign-in confirmed" }),
  ).toBeVisible();

  const answer = await exchange();
  expect(answer.token).toMatch(/^ndc_/);
  const me = await request.get("/api/v1/cli/workspaces", {
    headers: { authorization: `Bearer ${answer.token}` },
  });
  expect(me.ok()).toBe(true);
});

/** A signed-in person's browser (`page`) posting the confirm form with these headers. */
async function confirmWith(
  page: Page,
  request: APIRequestContext,
  baseURL: string,
  headers: Record<string, string>,
) {
  const cli = cliRequest(request, baseURL);
  await cli.post("start", { challenge: cli.challenge });
  const response = await page.request.post(
    `/api/v1/cli/login/approve/${cli.challenge}`,
    { headers },
  );
  const exchange = await cli.post("exchange", { verifier: cli.verifier });
  return { status: response.status(), exchange: await exchange.json() };
}

test("a browser that hides the Origin on its own form still confirms", async ({
  page,
  request,
  baseURL,
}) => {
  await setAuthSource(page);
  await signIn(page);
  // What a browser sends for a same-origin form post under no-referrer.
  const { status, exchange } = await confirmWith(page, request, baseURL!, {
    origin: "null",
    "sec-fetch-site": "same-origin",
  });
  expect(status).toBe(200);
  expect(exchange.token).toMatch(/^ndc_/);
});

test("a cross-site form cannot confirm a CLI login", async ({
  page,
  request,
  baseURL,
}) => {
  await setAuthSource(page);
  await signIn(page);
  for (const headers of [
    { origin: "https://attacker.example", "sec-fetch-site": "cross-site" },
    { origin: "null", "sec-fetch-site": "cross-site" },
  ]) {
    const { status, exchange } = await confirmWith(
      page,
      request,
      baseURL!,
      headers,
    );
    expect(status).toBe(403);
    expect(exchange).toEqual({ pending: true });
  }
});
