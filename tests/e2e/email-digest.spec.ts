import { close, expect, newPage, test } from "./coverage";
import { accounts, runSql, signedIn } from "./fixtures";
import { clientAddress, clientIp } from "./client-ips";

// The test server has no mail binding, so it sends no email. The settings get the address through a changed response.
test("chooses the kinds and the frequency of the email digest", async ({ browser }) => {
  const users = await accounts();
  const context = await signedIn(browser, "newcomer", clientIp("email-digest", 116));
  try {
    const page = await newPage(context);
    await page.route("**/api/notifications", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      return route.fulfill({ response, json: { ...((await response.json()) as object), emailTo: "newcomer@example.test" } });
    });
    const open = async (): Promise<void> => {
      await page.goto("/streamers?dialog=notifications");
      await page.getByRole("button", { name: "Notification settings", exact: true }).click();
    };
    await open();
    const replies = page.getByRole("switch", { name: "Replies to my comments Email", exact: true });
    const inApp = page.getByRole("switch", { name: "Replies to my comments In app", exact: true });
    await expect(page.getByText("of the selected kinds to newcomer@example.test.")).toBeVisible();
    await expect(replies).not.toBeChecked();
    await expect(page.getByRole("radio", { name: "Weekly" })).toBeChecked();
    await replies.click();
    await page.getByRole("radio", { name: "Daily" }).check();
    await expect(page.locator(".notification-save-status")).toHaveText("Notification preferences saved.");
    await open();
    await expect(replies).toBeChecked();
    await expect(page.getByRole("radio", { name: "Daily" })).toBeChecked();
    // Three columns fit a phone.
    await page.setViewportSize({ width: 320, height: 700 });
    const sheet = page.locator(".notification-settings");
    expect(await sheet.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    // An email copies an in-app notification.
    await inApp.click();
    await expect(replies).not.toBeChecked();
    await expect(replies).toBeDisabled();
  } finally {
    await close(context);
    await runSql("email-digest-settings-cleanup", [
      `DELETE FROM notification_emails WHERE user_id='${users.newcomer.id}';`,
      `DELETE FROM notification_preferences WHERE user_id='${users.newcomer.id}';`,
    ]);
  }
});

test("stops the emails from the link without a sign-in, with the button and with one click", async ({ browser }) => {
  const users = await accounts();
  const token = "5e".repeat(32);
  const row = (topics: number): string =>
    `INSERT INTO notification_emails (user_id,topics,token,covered_at) VALUES ('${users.newcomer.id}',${topics},'${token}',1)
      ON CONFLICT(user_id) DO UPDATE SET topics=excluded.topics,token=excluded.token;`;
  await runSql("email-digest-seed", [row(1)]);
  const context = await browser.newContext({
    extraHTTPHeaders: { "CF-Connecting-IP": clientAddress("email-digest", 117) },
  });
  const owner = await signedIn(browser, "newcomer", clientIp("email-digest", 116));
  const topics = async (): Promise<boolean> => {
    const response = await owner.request.get("/api/notifications");
    return ((await response.json()) as { preferences: { email: { topics: boolean } } }).preferences.email.topics;
  };
  try {
    const page = await newPage(context);
    await page.goto(`/unsubscribe/${token}`);
    expect(await topics()).toBe(true);
    await page.getByRole("button", { name: "Stop emails" }).click();
    await expect(page.getByRole("status")).toContainText("Notification emails are off.");
    expect(await topics()).toBe(false);
    // The settings link of the email asks for a sign-in and then returns to the settings.
    await page.getByRole("link", { name: "Notification settings" }).click();
    await expect(page).toHaveURL(/\/sign-in\?next=%2Fnotifications%3Fview%3Dsettings$/u);
    await page.goto(`/unsubscribe/${"0".repeat(64)}`);
    await expect(page.getByRole("alert")).toContainText("This link is not valid.");

    // A mail provider sends the POST without cookies and without an Origin header (RFC 8058).
    await runSql("email-digest-seed-again", [row(1)]);
    expect(await topics()).toBe(true);
    const oneClick = await fetch(`http://localhost:5173/unsubscribe/${token}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "CF-Connecting-IP": clientAddress("email-digest", 117) },
      body: "List-Unsubscribe=One-Click",
    });
    expect(oneClick.status).toBe(200);
    expect(await topics()).toBe(false);

    const settings = await newPage(owner);
    await settings.goto("/notifications?view=settings");
    await expect(settings.getByRole("heading", { name: "Notification settings" })).toBeVisible();
  } finally {
    await Promise.all([close(context), close(owner)]);
    await runSql("email-digest-cleanup", [`DELETE FROM notification_emails WHERE user_id='${users.newcomer.id}';`]);
  }
});
