import { randomUUID } from "node:crypto";
import { newPage, close, test, expect } from "./coverage";
import { dateFromToday, runSql, signedIn } from "./fixtures";
import { clientIp } from "./client-ips";
import { FEATURE_HOST } from "./grid-helpers";

/**
 * Schedule publishing (docs/schedule-publishing.md). The local server has no platform credentials: the game list is
 * mocked in the browser, and the seeded channel has no tokens, so each publish call asks for a reconnect, which shows the state and the retry.
 */

const twitchId: string = randomUUID();
const youtubeId: string = randomUUID();

function connection(id: string, platform: string, scopes: string): string {
  const now: number = Date.now();
  return `INSERT INTO channel_connections(id,streamer_id,platform,external_id,display_name,scopes,status,status_code,created_at,updated_at,last_event_at,support_events) VALUES ('${id}',${FEATURE_HOST},'${platform}','pub-${platform}','Publish ${platform}','${scopes}','active',NULL,${now},${now},NULL,1);`;
}

const cleanup: string[] = [
  `DELETE FROM schedule_publish_settings WHERE streamer_id=${FEATURE_HOST};`,
  `DELETE FROM channel_connections WHERE id IN ('${twitchId}','${youtubeId}');`,
  `DELETE FROM stream_events WHERE streamer_id=${FEATURE_HOST} AND title LIKE 'Publish test%';`,
  // The writes of this spec count against the owner's quotas, which the next schedule spec needs.
  "DELETE FROM app_rate_limits WHERE key IN ('content:'||(SELECT id FROM user WHERE name='featureowner'),'write:'||(SELECT id FROM user WHERE name='featureowner'));",
];

test.beforeEach(async () => {
  await runSql("schedule-publishing-seed", [
    ...cleanup,
    // Twitch has the schedule scope; YouTube was connected before publishing and has only the read scope.
    connection(twitchId, "twitch", "user:read:chat channel:manage:schedule"),
    connection(youtubeId, "youtube", "https://www.googleapis.com/auth/youtube.readonly"),
  ]);
});

test.afterAll(async () => {
  await runSql("schedule-publishing-cleanup", cleanup);
});

test("the owner turns publishing on, publishes a stream with a game, and deletes it everywhere", async ({
  browser,
}) => {
  const owner = await signedIn(browser, "featureowner", clientIp("schedule-publishing", 196));
  try {
    const page = await newPage(owner);
    await page.goto("/tools?view=channels");
    const panel = page.getByRole("region", { name: "Schedule publishing" });
    await panel.getByRole("switch", { name: "Publish to Twitch" }).check();
    await panel.getByRole("switch", { name: "Publish to YouTube" }).check();
    // YouTube needs the write scope: the panel asks for one reconnect. Twitch has it.
    await expect(panel.getByText("Reconnect YouTube to allow schedule publishing.")).toBeVisible();
    await expect(panel.getByText("Reconnect Twitch to allow schedule publishing.")).toHaveCount(0);
    await expect(panel.getByRole("checkbox", { name: /game name to the YouTube/ })).toBeChecked();

    await page.route("**/api/schedule/games?*", (route) =>
      route.fulfill({ json: { games: [{ id: "1000002", name: "Test Quest", cover: null }] } }),
    );
    await page.goto("/@feature_host?view=schedule");
    await page.locator("main").getByRole("button", { name: "Schedule a stream", exact: true }).click();
    const form = page.getByRole("dialog", { name: "Schedule a stream" });
    await form.getByLabel("Title").fill("Publish test night");
    await form.getByLabel("Date").fill(dateFromToday(4));
    await form.getByLabel("Start time").fill("20:00");
    await form.getByRole("searchbox", { name: "Game (optional)" }).fill("quest");
    await form.getByRole("button", { name: "Test Quest" }).click();
    await expect(form.getByRole("button", { name: "Remove Test Quest" })).toBeVisible();
    const publish = form.getByRole("group", { name: "Publish to" });
    await expect(publish.getByRole("checkbox", { name: "YouTube" })).toBeDisabled();
    await expect(publish.getByText("Reconnect YouTube in Channels to publish there.")).toBeVisible();
    await publish.getByRole("checkbox", { name: "Twitch" }).check();
    // A repeat cannot be published.
    await form.getByLabel("Repeat weekly").check();
    await expect(publish.getByText(/Only a single stream can be published/)).toBeVisible();
    await form.getByLabel("Repeat weekly").uncheck();
    const saving = page.waitForResponse(
      (response) => response.url().endsWith("/api/events") && response.request().method() === "POST",
    );
    await form.getByRole("button", { name: "Save" }).click();
    const saved = (await (await saving).json()) as {
      event: { game: { name: string } | null };
      publications: { platform: string; state: string }[];
    };
    expect(saved.event.game?.name).toBe("Test Quest");
    expect(saved.publications.map((item) => [item.platform, item.state])).toEqual([["twitch", "failed"]]);
    await expect(page.locator(".sb-toast")).toContainText("Stream saved. Twitch did not get the change.");

    await page.locator(".sched-row").filter({ hasText: "Publish test night" }).getByRole("button").first().click();
    const dialog = page.getByRole("dialog", { name: "Publish test night" });
    await expect(dialog.getByText("Test Quest")).toBeVisible();
    const twitch = dialog.locator("[data-publication=twitch]");
    await expect(twitch).toContainText("Not published");
    await expect(twitch).toContainText("Reconnect the channel in Channels, then try again.");
    await twitch.getByRole("button", { name: "Try again" }).click();
    await expect(page.locator(".sb-toast")).toContainText("Reconnect the channel in Channels, then try again.");

    await dialog.getByRole("button", { name: "Delete" }).click();
    await page
      .getByRole("dialog", { name: "Delete this stream?" })
      .getByRole("button", { name: "Delete stream" })
      .click();
    await expect(page.locator(".sb-toast")).toContainText("Stream deleted.");
    await expect(page.locator(".sched-row").filter({ hasText: "Publish test night" })).toHaveCount(0);
  } finally {
    await close(owner);
  }
});
