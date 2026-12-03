import type { Locator } from "@playwright/test";
import { newPage, close, test, expect, type Browser, type BrowserContext, type Page } from "./coverage";
import { runSql } from "./fixtures";
import { signedIn } from "./live-helpers";
import { clientIp } from "./client-ips";
import {
  CHAT_CELL,
  FEATURE_HOST,
  OBS_KEY,
  POLL_CELL,
  defaultLayers,
  layersSql,
  obsKeySql,
  selectLayer,
  storedLayers,
} from "./grid-helpers";
import type { OverlayState } from "../../app/types";

// The layers of Live Studio that go on air from their details panel: the message banner with its time, and the goal.
const BANNER_IP = clientIp("live-layers", 87);
const GOAL_IP = clientIp("live-layers", 88);
const OBS_IP = clientIp("live-layers", 89);

const noMessage = `UPDATE overlay_state SET message='', message_style='info', message_hide_s=0, message_until=0 WHERE streamer_id=${FEATURE_HOST};`;

test.beforeEach(async () => {
  await runSql("live-layers-reset", [obsKeySql, noMessage]);
});

test.afterAll(async () => {
  await runSql("live-layers-cleanup", [defaultLayers, noMessage]);
});

async function obsPage(browser: Browser): Promise<Page> {
  const page = await newPage(browser, {
    viewport: { width: 1920, height: 1080 },
    extraHTTPHeaders: { "CF-Connecting-IP": `192.0.2.${OBS_IP}` },
  });
  await page.goto(`/@feature_host/overlay?key=${OBS_KEY}`);
  return page;
}

async function overlay(context: BrowserContext): Promise<OverlayState> {
  const response = await context.request.get("/api/overlay");
  return ((await response.json()) as { overlay: OverlayState }).overlay;
}

async function pick(page: Page, select: Locator, option: string): Promise<void> {
  await select.click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

test("a message banner without a text shows nothing on OBS, and a banner hides after its time", async ({ browser }) => {
  test.setTimeout(90_000);
  // The banner is on the grid and its layer is on, but it has no text.
  await runSql("live-layers-banner", [layersSql({ cells: { horizontal: { poll: POLL_CELL, message: CHAT_CELL } } })]);
  const owner = await signedIn(browser, "featureowner", BANNER_IP);
  const obs = await obsPage(browser);
  const obsMessage = obs.locator('.ov-layer[data-layer="message"]');
  await expect(obs.locator('.ov-layer[data-layer="poll"]')).toHaveCount(1);
  await expect(obsMessage).toHaveCount(0);
  await expect(obs.locator("[data-message-off]")).toHaveCount(0);

  const page = await newPage(owner);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/tools?view=live");
  const panel = (await selectLayer(page, "message")).locator('[data-live-part="message"]');
  const show = panel.locator("[data-live-message-show]");
  const state = panel.locator("[data-live-message-state]");
  // The picture of the studio marks the place of the banner. The panel shows it as off air.
  const editor = page.locator("[data-composition-editor]");
  await expect(editor.locator("[data-message-off]")).toHaveText("Message banner: nothing on stream");
  await expect(state).toHaveAttribute("data-live-message-state", "off");
  await expect(panel.locator("[data-live-message]")).toHaveAttribute("placeholder", "No text: the banner does not show");
  await expect(show).toBeDisabled();

  // "Hide after" is one setting: the times of the list, or a time that the owner types.
  const hide = panel.getByRole("combobox", { name: "Hide after" });
  await hide.click();
  await expect(page.getByRole("option")).toHaveText([
    "Stay until I hide it",
    "15 seconds",
    "30 seconds",
    "1 minute",
    "5 minutes",
    "Custom time",
  ]);
  await page.getByRole("option", { name: "Custom time", exact: true }).click();
  await panel.locator("[data-live-message]").fill("Back soon");
  const amount = panel.getByRole("textbox", { name: "Time", exact: true });
  const range = panel.locator("[data-live-message-range]");
  await expect(range).toHaveText("From 5 seconds to 24 hours.");
  // A time outside the limits shows an error, and the button waits. The page changes no value.
  for (const bad of ["4", "1.5", "0", "abc", "86401"]) {
    await amount.fill(bad);
    await expect(range).toHaveText("Enter a whole number from 5 seconds to 24 hours.");
    await expect(range).toHaveAttribute("role", "alert");
    await expect(amount).toHaveAttribute("aria-invalid", "true");
    await expect(amount).toHaveValue(bad);
    await expect(show).toBeDisabled();
  }
  await pick(page, panel.getByRole("combobox", { name: "Unit of time" }), "hours");
  await amount.fill("25");
  await expect(range).toHaveAttribute("role", "alert");
  await amount.fill("24");
  await expect(range).not.toHaveAttribute("role", "alert");
  await expect(show).toBeEnabled();
  // The API refuses such a time too.
  const refused = await owner.request.post("/api/overlay", {
    data: { action: "message", text: "Back soon", style: "info", hideAfter: 4 },
  });
  expect(refused.status()).toBe(400);
  expect(await overlay(owner)).toMatchObject({ message: "", messageHideAfter: 0, messageUntil: 0 });

  // 6 seconds: the banner comes on OBS with its time, and the panel counts it down.
  await pick(page, panel.getByRole("combobox", { name: "Unit of time" }), "seconds");
  await amount.fill("6");
  await expect(show).toHaveText("Put on stream");
  const before: number = Date.now();
  await show.click();
  await expect(obsMessage).toContainText("Back soon");
  await expect(state).toHaveAttribute("data-live-message-state", "on");
  await expect(panel.locator("[data-live-message-left]")).toHaveText(/^Hides in 0:0[0-6]$/);
  await expect(editor.locator("[data-message-off]")).toHaveCount(0);
  const running: OverlayState = await overlay(owner);
  expect(running).toMatchObject({ message: "Back soon", messageHideAfter: 6 });
  expect(running.messageUntil).toBeGreaterThan(before);

  // After the time the banner leaves OBS without an action of the owner. The text stays in the panel.
  await expect(obsMessage).toHaveCount(0, { timeout: 15_000 });
  await expect(state).toHaveAttribute("data-live-message-state", "off");
  await expect(panel.locator("[data-live-message-ended]")).toHaveText("The time ended: the banner is off stream");
  await expect(editor.locator("[data-message-off]")).toBeVisible();
  await expect(panel.locator("[data-live-message]")).toHaveValue("Back soon");
  // An OBS page that opens after the end does not show the banner, and the server sends it no text.
  const late = await obsPage(browser);
  await expect(late.locator('.ov-layer[data-layer="poll"]')).toHaveCount(1);
  await expect(late.locator('.ov-layer[data-layer="message"]')).toHaveCount(0);
  const live = (await (await late.request.get("/api/live/feature_host")).json()) as { overlay?: { message?: string } };
  expect(live.overlay?.message ?? "").toBe("");
  await close(late);

  // The owner puts it on stream again with a time of the list, then lets it stay.
  await pick(page, hide, "5 minutes");
  await expect(panel.locator("[data-live-message-custom]")).toHaveCount(0);
  await expect(show).toHaveText("Put on stream");
  await show.click();
  await expect(obsMessage).toContainText("Back soon");
  await expect(panel.locator("[data-live-message-left]")).toHaveText(/^Hides in [45]:\d\d$/);
  expect(await overlay(owner)).toMatchObject({ messageHideAfter: 300 });
  await pick(page, hide, "Stay until I hide it");
  await expect(show).toHaveText("Update on stream");
  await show.click();
  await expect(panel.locator("[data-live-message-left]")).toHaveCount(0);
  expect(await overlay(owner)).toMatchObject({ message: "Back soon", messageHideAfter: 0, messageUntil: 0 });
  await expect(obsMessage).toContainText("Back soon");
  await panel.locator("[data-live-message-off]").click();
  await expect(obsMessage).toHaveCount(0);
  await close(obs);
  await close(page);
});

test("the goal goes on air and off air from its details panel in Live Studio", async ({ browser }) => {
  await runSql("live-layers-goal", [
    layersSql({
      goal: { enabled: false, title: "New subscribers", target: 40 },
      cells: { horizontal: { poll: POLL_CELL, goal: { c: 0, r: 4, w: 8, h: 2 } } },
    }),
  ]);
  const owner = await signedIn(browser, "featureowner", GOAL_IP);
  const obs = await obsPage(browser);
  const obsGoal = obs.locator("[data-overlay-goal]");
  await expect(obs.locator('.ov-layer[data-layer="poll"]')).toHaveCount(1);
  await expect(obsGoal).toHaveCount(0);

  const page = await newPage(owner);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/tools?view=live");
  const panel = await selectLayer(page, "goal");
  // The panel has the state on air first, then the count, then the settings of the goal.
  const air = panel.locator("[data-props-air]");
  const button = panel.locator("[data-props-show]");
  await expect(air).toHaveAttribute("data-props-air", "off");
  await expect(air.locator(".tl-state")).toHaveText("Off air");
  await expect(button).toHaveText("Put on air");
  await expect(panel.locator("[data-goal-progress]")).toHaveText("0 of 40");
  await expect(panel.locator("[data-goal-title-input]")).toHaveValue("New subscribers");
  await expect(panel.getByRole("combobox", { name: "Counts" })).toBeVisible();
  await expect(panel.locator("[data-goal-target]")).toHaveValue("40");
  await expect(panel.getByRole("button", { name: "Start again" })).toBeVisible();

  await button.click();
  await expect(air).toHaveAttribute("data-props-air", "on");
  await expect(air.locator(".tl-state")).toHaveText("On air");
  await expect(button).toHaveText("Take off air");
  await expect(obsGoal).toContainText("New subscribers · 0 of 40");
  expect((await storedLayers(page)).goal.enabled).toBe(true);

  await button.click();
  await expect(air).toHaveAttribute("data-props-air", "off");
  await expect(button).toHaveText("Put on air");
  await expect(obsGoal).toHaveCount(0);
  expect((await storedLayers(page)).goal.enabled).toBe(false);
  await close(obs);
  await close(page);
});
