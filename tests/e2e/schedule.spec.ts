import { readFile } from "node:fs/promises";
import { newPage, close } from "./coverage";
import { expect, test } from "./coverage";
import { dateFromToday, origin, runSql, signedIn } from "./fixtures";
import { clientIp } from "./client-ips";

test("viewers see the feed, the calendar views on desktop only, and a stable column", async ({ page }) => {
  await page.goto("/@feature_host?view=schedule");
  await expect(page.getByRole("heading", { name: "Stream schedule" })).toBeVisible();
  const hero = page.locator(".sched-hero");
  await expect(hero.getByRole("button", { name: "Mic shootout" })).toBeVisible();
  await expect(hero.getByRole("link", { name: "Mic shootout" })).toHaveAttribute("href", /entry=/);
  await expect(hero.getByRole("link", { name: /Watch on YouTube/ })).toBeVisible();
  await expect(page.locator(".sched-upcoming")).toContainText("Variety night");
  // The "Up next" card spans the same width as the rows below it, also without a picture.
  const heroWidth = (await hero.boundingBox())?.width ?? 0;
  const rowWidth = (await page.locator(".sched-upcoming .sched-row").first().boundingBox())?.width ?? 0;
  expect(Math.abs(heroWidth - rowWidth)).toBeLessThanOrEqual(1);
  await expect(page.locator(".sched-upcoming .series-note")).toContainText("every");
  await expect(page.locator(".sched-past").getByRole("link", { name: /Watch replay/ })).toHaveAttribute(
    "href",
    "https://twitch.tv/videos/1",
  );
  const width = async (): Promise<number> => (await page.locator(".page-column").boundingBox())?.width ?? 0;
  const feedWidth = await width();
  for (const mode of ["Day", "Week", "Month"]) {
    await page.getByRole("button", { name: mode, exact: true }).click();
    await expect(page.getByRole("button", { name: mode, exact: true })).toHaveAttribute("aria-pressed", "true");
    expect(await width()).toBe(feedWidth);
  }
  await expect(page.locator("table.month-grid")).toBeVisible();
  await page.getByRole("button", { name: "Week", exact: true }).click();
  await expect(page.locator(".cal-grid .cal-event").first()).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("button", { name: "Week", exact: true })).toBeHidden();
  await expect(page.getByRole("note")).toContainText("Week and Month views are available on larger screens.");
  await expect(page.locator(".sched-hero")).toBeVisible();
});

test("the event dialog shows the stream and the .ics feed serves the schedule", async ({ page, request }) => {
  await page.goto("/@feature_host?view=schedule");
  await page.locator(".sched-hero").getByRole("button", { name: "Mic shootout" }).click();
  const dialog = page.getByRole("dialog", { name: "Mic shootout" });
  await expect(dialog).toContainText("Bring your questions.");
  // A stream on two platforms is one entry with a link to each.
  await expect(dialog.getByRole("link", { name: /Watch on Twitch/ })).toHaveAttribute(
    "href",
    "https://twitch.tv/feature_host",
  );
  await expect(dialog.getByRole("link", { name: /Watch on YouTube/ })).toHaveAttribute(
    "href",
    "https://www.youtube.com/watch?v=mic-video",
  );
  const downloading = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Add to calendar" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("Mic-shootout.ics");
  const path: string | null = await download.path();
  expect(path).not.toBeNull();
  expect(await readFile(path, "utf8")).toContain("SUMMARY:Mic shootout");
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await dialog.getByRole("button", { name: "Copy link" }).click();
  await expect(page.locator(".sb-toast")).toContainText("Link copied.");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("?view=schedule&event=");
  await expect(dialog.getByRole("button", { name: "Edit" })).toHaveCount(0);
  await expect(page).toHaveURL(/event=/);
  const feed = await request.get("/@feature_host/schedule.ics");
  expect(feed.status()).toBe(200);
  expect(feed.headers()["content-type"]).toBe("text/calendar; charset=utf-8");
  expect(feed.headers()["cache-control"]).toBe("public, max-age=300");
  const text = await feed.text();
  expect(text).toContain("BEGIN:VCALENDAR\r\n");
  expect(text).toMatch(/UID:[0-9a-f-]{36}@streambullets\.com/);
  expect(text).toContain("SUMMARY:Mic shootout");
  expect((await request.get("/@suspended_host/schedule.ics")).status()).toBe(404);
  expect((await request.get("/@nobody_here/schedule.ics")).status()).toBe(404);
});

test("an open Schedule tab moves a stream from upcoming to live to ended", async ({ page }) => {
  // Seeded Mic shootout starts tomorrow and lasts three hours.
  await page.clock.install({ time: Date.now() });
  await page.goto("/@feature_host?view=schedule");
  const hero = page.locator(".sched-hero");
  await expect(hero).toHaveClass(/status-scheduled/);
  await expect(hero).toContainText("Mic shootout");
  await page.clock.fastForward("25:00:00");
  await expect(hero).toHaveClass(/status-live/);
  await expect(hero).toContainText("Scheduled now");
  await expect(hero).toContainText("Mic shootout");
  await page.clock.fastForward("03:00:00");
  await expect(hero).toContainText("Variety night");
  await expect(page.locator(".sched-past")).toContainText("Mic shootout");
});

test("an open page without the polls view does not render each second", async ({ page }) => {
  await page.clock.install({ time: Date.now() });
  // Count the timers of about one second, the tick of the battle clock.
  await page.addInitScript(() => {
    const schedule = globalThis.setTimeout;
    Object.assign(globalThis, { secondTimers: 0 });
    globalThis.setTimeout = ((handler: TimerHandler, ms?: number, ...rest: unknown[]) => {
      if (ms !== undefined && ms > 900 && ms <= 1000)
        Object.assign(globalThis, {
          secondTimers: (globalThis as unknown as { secondTimers: number }).secondTimers + 1,
        });
      return schedule(handler, ms, ...rest);
    }) as typeof setTimeout;
  });
  const count = (): Promise<number> =>
    page.evaluate(() => (globalThis as unknown as { secondTimers: number }).secondTimers);
  for (const view of ["topics", "schedule"]) {
    await page.goto(`/@feature_host?view=${view}`);
    await expect(page.getByRole("heading", { name: "Feature host" })).toBeVisible();
    await page.evaluate(() => Object.assign(globalThis, { secondTimers: 0 }));
    await page.clock.runFor(60_000);
    expect(await count(), view).toBeLessThan(3);
  }
  // The polls view keeps its clock for battle and poll timers.
  await page.goto("/@feature_host?view=polls");
  await expect(page.getByRole("heading", { name: "Feature host" })).toBeVisible();
  await page.evaluate(() => Object.assign(globalThis, { secondTimers: 0 }));
  await page.clock.runFor(10_000);
  expect(await count()).toBeGreaterThanOrEqual(9);
});

test("an open Topics tab shows and hides the live badge as a stream starts and ends", async ({ page }) => {
  await page.clock.install({ time: Date.now() });
  await page.goto("/@feature_host");
  const badge = page.locator(".live-pill");
  const strip = page.locator(".live-strip");
  await expect(page.getByRole("heading", { name: "Feature host" })).toBeVisible();
  await expect(badge).toHaveCount(0);
  await page.clock.fastForward("25:00:00");
  await expect(badge).toContainText("Mic shootout");
  await expect(strip).toContainText("Mic shootout");
  await page.clock.fastForward("03:00:00");
  await expect(badge).toHaveCount(0);
  await expect(strip).toHaveCount(0);
});

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
interface BrandBoxes {
  brand: Box;
  avatar: Box;
  name: Box;
  badge: Box | null;
}

test("on a phone the live badge is below the name of the streamer, and the header keeps its height", async ({
  page,
}) => {
  const boxes = (): Promise<BrandBoxes> =>
    page.locator(".streamer-brand").evaluate((brand: Element): BrandBoxes => {
      const box = (element: Element): Box => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return { x, y, width, height };
      };
      const part = (selector: string): Box => {
        const element: Element | null = brand.querySelector(selector);
        if (!element) throw new Error(`The brand has no ${selector}.`);
        return box(element);
      };
      const badge: Element | null = brand.querySelector(".live-pill");
      return {
        brand: box(brand),
        avatar: part(".brand-avatar"),
        name: part(".streamer-name"),
        badge: badge && box(badge),
      };
    });
  /** The boxes while the stream is on: the badge is there. */
  const onAir = async (): Promise<BrandBoxes & { badge: Box }> => {
    const all: BrandBoxes = await boxes();
    if (!all.badge) throw new Error("The brand has no live badge.");
    return { ...all, badge: all.badge };
  };
  const badge = page.locator(".streamer-brand .live-pill");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.install({ time: Date.now() });
  await page.goto("/@feature_host");
  await expect(page.locator(".streamer-brand .streamer-name")).toHaveText("Feature host");
  await expect(badge).toHaveCount(0);
  // No stream: the name is at the middle of the avatar, and the brand has no empty second row.
  const quiet: BrandBoxes = await boxes();
  expect(quiet.name.y + quiet.name.height / 2).toBeCloseTo(quiet.avatar.y + quiet.avatar.height / 2, 0);

  await page.clock.fastForward("25:00:00");
  await expect(badge).toContainText("Mic shootout");
  const live = await onAir();
  // Below the name, with the left edge of the name. Not over the avatar and not over the name.
  expect(live.badge.x).toBeCloseTo(live.name.x, 0);
  expect(live.badge.y).toBeGreaterThanOrEqual(live.name.y + live.name.height);
  expect(live.badge.x).toBeGreaterThanOrEqual(live.avatar.x + live.avatar.width);
  // The badge is in the brand: the brand cuts nothing off. The brand and the avatar keep their place and size.
  expect(live.badge.x + live.badge.width).toBeLessThanOrEqual(live.brand.x + live.brand.width);
  expect(live.badge.y + live.badge.height).toBeLessThanOrEqual(live.brand.y + live.brand.height);
  expect(live.brand.height).toBe(quiet.brand.height);
  expect(live.avatar).toEqual(quiet.avatar);
  expect(live.name.x).toBe(quiet.name.x);
  // A pointer at the middle of the badge gets the badge, not the link to the page below it.
  await badge.click();
  await expect(page).toHaveURL(/[?&]view=schedule/);

  // A long name stays one line that ends with an ellipsis, as without a stream. The badge stays below it, and the
  // brand keeps its box.
  const name = page.locator(".streamer-brand .streamer-name");
  await name.evaluate((element: Element): void => {
    element.textContent = "Bartholomew the Magnificent Speedrunner of Lordran";
  });
  expect(
    await name.evaluate((element: Element): boolean => {
      const style: CSSStyleDeclaration = getComputedStyle(element);
      return style.textOverflow === "ellipsis" && element.scrollWidth > element.clientWidth;
    }),
  ).toBe(true);
  const long = await onAir();
  expect(long.name.height).toBe(live.name.height);
  expect(long.badge.x).toBeCloseTo(long.name.x, 0);
  expect(long.badge.y).toBeGreaterThanOrEqual(long.name.y + long.name.height);
  expect(long.brand).toEqual(live.brand);

  // A 320 px phone has no room below the name: the badge stays in the brand, over the lower edge of the avatar.
  await page.setViewportSize({ width: 320, height: 700 });
  await expect(badge).toBeVisible();
  const narrow = await onAir();
  expect(narrow.badge.x + narrow.badge.width).toBeLessThanOrEqual(narrow.brand.x + narrow.brand.width);
  expect(narrow.badge.y + narrow.badge.height).toBeLessThanOrEqual(narrow.brand.y + narrow.brand.height);
  expect(narrow.brand.height).toBe(quiet.brand.height);
  expect(await page.evaluate((): number => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);

  // A desktop keeps the badge beside the name.
  await page.setViewportSize({ width: 1280, height: 720 });
  const wide = await onAir();
  expect(wide.badge.x).toBeGreaterThanOrEqual(wide.name.x + wide.name.width);
  expect(wide.badge.y).toBeLessThan(wide.name.y + wide.name.height);

  await page.clock.fastForward("03:00:00");
  await expect(badge).toHaveCount(0);
});

test("the owner schedules a weekly stream, edits, cancels and deletes it", async ({ browser }) => {
  const context = await signedIn(browser, "featureowner", clientIp("schedule", 125));
  let created: { id: string; seriesId: string | null } | null = null;
  const page = await newPage(context);
  try {
    await page.goto("/@feature_host?view=schedule");
    await page.locator("main").getByRole("button", { name: "Schedule a stream", exact: true }).click();
    const form = page.getByRole("dialog", { name: "Schedule a stream" });
    await form.getByLabel("Title").fill("Speedrun practice");
    await form.getByLabel("Date").fill(dateFromToday(3));
    await form.getByLabel("Start time").fill("19:30");
    await form.getByLabel("Repeat weekly").check();
    await expect(form.getByRole("group", { name: "Repeat on" }).getByRole("button", { pressed: true })).toHaveCount(1);
    const saving = page.waitForResponse(
      (response) => response.url().endsWith("/api/events") && response.request().method() === "POST",
    );
    await form.getByRole("button", { name: "Save" }).click();
    const response = await saving;
    expect(response.status()).toBe(200);
    created = ((await response.json()) as { event: { id: string; seriesId: string | null } }).event;
    await expect(form).toBeHidden();
    await expect(page.locator(".sb-toast")).toContainText("Stream saved.");
    const row = page.locator(".sched-row").filter({ hasText: "Speedrun practice" });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("every");
    await row.getByRole("button").first().click();
    const dialog = page.getByRole("dialog", { name: "Speedrun practice" });
    await dialog.getByRole("button", { name: "Edit" }).click();
    const edit = page.getByRole("dialog", { name: "Edit stream" });
    await edit.getByRole("button", { name: "Back", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Speedrun practice", exact: true })).toBeVisible();
    await page.getByRole("dialog").getByRole("button", { name: "Edit", exact: true }).click();
    await edit.getByLabel("Title").fill("Speedrun practice night");
    await edit.getByRole("radio", { name: "This and following streams" }).check();
    await edit.getByRole("button", { name: "Save" }).click();
    await expect(page.locator(".sched-row").filter({ hasText: "Speedrun practice night" })).toHaveCount(1);
    await page.locator(".sched-row").filter({ hasText: "Speedrun practice night" }).getByRole("button").first().click();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel stream" }).click();
    const cancellation = page.getByRole("dialog", { name: "Cancel this stream?" });
    await page.route(
      "**/api/events/*",
      async (route) => {
        if (route.request().method() !== "PATCH") return route.continue();
        await route.fulfill({ status: 503, json: { error: "The request failed. Please try again." } });
      },
      { times: 1 },
    );
    await cancellation.getByRole("button", { name: "Cancel stream" }).click();
    await expect(cancellation.getByRole("alert")).toHaveText("The request failed. Please try again.");
    await expect(cancellation.getByRole("button", { name: "Cancel stream" })).toBeEnabled();
    await cancellation.getByRole("button", { name: "Cancel stream" }).click();
    await expect(page.locator(".sb-toast")).toContainText("Stream cancelled.");
    const cancelled = page.locator(".sched-row.status-cancelled").filter({ hasText: "Speedrun practice night" });
    await expect(cancelled).toContainText("Cancelled");
    const feed = await context.request.get("/@feature_host/schedule.ics");
    expect(await feed.text()).toContain("STATUS:CANCELLED");
    await cancelled.getByRole("button").first().click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
    const confirm = page.getByRole("dialog", { name: "Delete this stream?" });
    await confirm.getByRole("radio", { name: "This and following streams" }).check();
    await confirm.getByRole("button", { name: "Delete stream" }).click();
    await expect(page.locator(".sched-row").filter({ hasText: "Speedrun practice" })).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator("button.fab")).toHaveText("Schedule a stream");
    await page.locator("button.fab").click();
    const picker = form.getByRole("button", { name: /Linked topics/ });
    await picker.click();
    await form.getByRole("button", { name: "Mic shootout", exact: true }).click();
    await picker.click();
    await form.getByRole("button", { name: "Remove Mic shootout" }).click();
    await expect(picker).toContainText("0 / 5");
    await expect(form.getByRole("searchbox", { name: "Search topics" })).toBeHidden();
  } finally {
    if (created) {
      const series: string = created.seriesId ? ` OR series_id='${created.seriesId}'` : "";
      await runSql("schedule-weekly-cleanup", [
        `DELETE FROM stream_events WHERE id='${created.id}'${series};`,
        ...(created.seriesId ? [`DELETE FROM stream_series WHERE id='${created.seriesId}';`] : []),
      ]);
    }
    await close(context);
  }
});

test("the calendar keeps far-off streams after the owner creates and cancels them there", async ({ browser }) => {
  const context = await signedIn(browser, "featureowner", clientIp("schedule", 128));
  const page = await newPage(context);
  await page.goto("/@feature_host?view=schedule&mode=month");
  // Fetch a range five months beyond the initial window.
  for (let step = 0; step < 5; step += 1) await page.getByRole("button", { name: "Next", exact: true }).click();
  const chip = (title: string) => page.locator(".month-chip").filter({ hasText: title });
  const create = async (title: string, days: number): Promise<void> => {
    await page.locator(".sched-toolbar").getByRole("button", { name: "Schedule a stream" }).click();
    const form = page.getByRole("dialog", { name: "Schedule a stream" });
    await form.getByLabel("Title").fill(title);
    await form.getByLabel("Date").fill(dateFromToday(days));
    await form.getByLabel("Start time").fill("19:30");
    await form.getByRole("button", { name: "Save" }).click();
    await expect(form).toBeHidden();
  };
  await create("Far stream one", 160);
  await expect(chip("Far stream one")).toBeVisible();
  await create("Far stream two", 161);
  await expect(chip("Far stream one")).toBeVisible();
  await expect(chip("Far stream two")).toBeVisible();
  await chip("Far stream one").click();
  await page.getByRole("dialog").getByRole("button", { name: "Cancel stream" }).click();
  await page
    .getByRole("dialog", { name: "Cancel this stream?" })
    .getByRole("button", { name: "Cancel stream" })
    .click();
  await expect(page.locator(".sb-toast")).toContainText("Stream cancelled.");
  await expect(page.locator(".month-chip.status-cancelled").filter({ hasText: "Far stream one" })).toBeVisible();
  await expect(chip("Far stream two")).toBeVisible();
  const range = `from=${Date.now() + 150 * 86_400_000}&to=${Date.now() + 170 * 86_400_000}`;
  const listed = await context.request.get(`/api/streamers/feature_host/events?${range}`);
  for (const event of ((await listed.json()) as { events: { id: string; title: string }[] }).events)
    if (event.title.startsWith("Far stream"))
      expect((await context.request.delete(`/api/events/${event.id}`)).status()).toBe(200);
  await close(context);
});

test("switching from Day to Week far ahead fetches the rest of the week", async ({ browser }) => {
  const context = await signedIn(browser, "featureowner", clientIp("schedule", 129));
  const page = await newPage(context);
  await page.goto("/@feature_host?view=schedule&mode=week");
  // Open Day view 22 weeks beyond the initial window.
  for (let step = 0; step < 22; step += 1) await page.getByRole("button", { name: "Next", exact: true }).click();
  await page.getByRole("button", { name: "Day", exact: true }).click();
  await expect(page.getByRole("button", { name: "Day", exact: true })).toHaveAttribute("aria-pressed", "true");
  // Add a stream to an already fetched week to require a fresh read.
  const day = new Date(Date.now() + 22 * 7 * 86_400_000);
  day.setDate(day.getDate() + (day.getDay() <= 4 ? 2 : -2));
  const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
  const tz = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const stream = { title: "Midweek far stream", date, time: "12:00", tz, durationMin: 60 };
  const created = await context.request.post("/api/events", {
    data: { ...stream, platform: "twitch", url: "https://twitch.tv/x" },
  });
  expect(created.status()).toBe(200);
  await page.getByRole("button", { name: "Week", exact: true }).click();
  await expect(page.locator(".cal-grid .cal-event").filter({ hasText: "Midweek far stream" })).toBeVisible();
  const { event } = (await created.json()) as { event: { id: string } };
  expect((await context.request.delete(`/api/events/${event.id}`)).status()).toBe(200);
  await close(context);
});

test("a page with only far-off streams keeps the calendar open to them", async ({ browser, page }) => {
  const owner = await signedIn(browser, "paginationowner", clientIp("schedule", 132));
  const stream = { title: "Distant premiere", date: dateFromToday(120), time: "12:00", tz: "UTC", durationMin: 60 };
  const created = await owner.request.post("/api/events", {
    data: { ...stream, platform: "twitch", url: "https://twitch.tv/x" },
  });
  expect(created.status()).toBe(200);
  // An empty Feed must keep the calendar views accessible.
  await page.goto("/@pagination_host?view=schedule");
  await expect(page.getByText("No streams in this date range.")).toBeVisible();
  await page.getByRole("button", { name: "Month", exact: true }).click();
  const today = new Date();
  const target = new Date(Date.now() + 120 * 86_400_000);
  const months = (target.getFullYear() - today.getFullYear()) * 12 + target.getMonth() - today.getMonth();
  for (let step = 0; step < months; step += 1) await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(page.locator(".month-chip").filter({ hasText: "Distant premiere" })).toBeVisible();
  await page.goto("/@pagination_host?view=schedule&mode=month");
  await expect(page.getByRole("button", { name: "Next", exact: true })).toBeVisible();
  const { event } = (await created.json()) as { event: { id: string } };
  expect((await owner.request.delete(`/api/events/${event.id}`)).status()).toBe(200);
  await close(owner);
});

test("the Day view gives early streams their own rows", async ({ browser }) => {
  const context = await signedIn(browser, "featureowner", clientIp("schedule", 131));
  const page = await newPage(context);
  await page.goto("/@feature_host?view=schedule&mode=day");
  const tz = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  // Create one daily series to stay within six creations/min; move two streams to 04:00 and 07:00.
  const stream = { title: "Early", date: dateFromToday(2), time: "01:00", tz, durationMin: 60 };
  const link = { platform: "twitch", url: "https://twitch.tv/x" };
  const created = await context.request.post("/api/events", { data: { ...stream, ...link, repeatDays: 127 } });
  expect(created.status()).toBe(200);
  const first = ((await created.json()) as { event: { id: string; startsAt: number } }).event;
  const range = `from=${first.startsAt}&to=${first.startsAt + 5 * 86_400_000}`;
  const listed = (await (await context.request.get(`/api/streamers/feature_host/events?${range}`)).json()) as {
    events: { id: string; title: string }[];
  };
  const others = listed.events.filter((event) => event.title === "Early" && event.id !== first.id).slice(0, 2);
  for (const [index, time] of ["04:00", "07:00"].entries()) {
    const edit = { action: "edit", scope: "one", ...stream, ...link, time };
    expect((await context.request.patch(`/api/events/${others[index].id}`, { data: edit })).status()).toBe(200);
  }
  for (let step = 0; step < 2; step += 1) await page.getByRole("button", { name: "Next", exact: true }).click();
  const blocks = page.locator(".cal-grid .cal-event").filter({ hasText: "Early" });
  await expect(blocks).toHaveCount(3);
  const boxes = await Promise.all([0, 1, 2].map(async (index: number) => (await blocks.nth(index).boundingBox())!));
  boxes.sort((a, b) => a.y - b.y);
  for (let index = 1; index < boxes.length; index += 1)
    expect(boxes[index].y).toBeGreaterThanOrEqual(boxes[index - 1].y + boxes[index - 1].height);

  // Overlapping streams at 04:00 must each open on click.
  const clash = listed.events.find(
    (event) => event.title === "Early" && ![first.id, ...others.map((o) => o.id)].includes(event.id),
  )!;
  const moved = { action: "edit", scope: "one", ...stream, ...link, time: "04:00", title: "Early clash" };
  expect((await context.request.patch(`/api/events/${clash.id}`, { data: moved })).status()).toBe(200);
  await page.reload();
  for (let step = 0; step < 2; step += 1) await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(blocks).toHaveCount(4);
  const pair = await Promise.all(
    ["Early clash", "Early"].map(async (title: string) => {
      const block = blocks.filter({ has: page.getByText(title, { exact: true }) });
      return { title, block, box: await block.nth(title === "Early" ? 1 : 0).boundingBox() };
    }),
  );
  const [a, b] = [pair[0].box!, pair[1].box!];
  expect(Math.abs(a.y - b.y)).toBeLessThan(1);
  expect(Math.max(a.x, b.x)).toBeGreaterThanOrEqual(Math.min(a.x + a.width, b.x + b.width));
  for (const { title, block } of pair) {
    await block.nth(title === "Early" ? 1 : 0).click();
    await expect(page.getByRole("dialog", { name: title })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }

  // A four-hour stream at 23:00 continues into the otherwise empty next day.
  const used = [first.id, clash.id, ...others.map((other) => other.id)];
  const night = listed.events.find((event) => event.title === "Early" && !used.includes(event.id))!;
  const owl = { title: "Night owl", time: "23:00", durationMin: 240 };
  const late = { action: "edit", scope: "one", ...stream, ...link, ...owl };
  expect((await context.request.patch(`/api/events/${night.id}`, { data: late })).status()).toBe(200);
  await page.reload();
  for (let step = 0; step < 3; step += 1) await page.getByRole("button", { name: "Next", exact: true }).click();
  const rest = page.locator(".cal-grid .cal-event").filter({ hasText: "Night owl" });
  await expect(rest).toBeVisible();
  const [restBox, topHour] = [await rest.boundingBox(), await page.locator(".cal-hour").first().boundingBox()];
  expect(Math.abs(restBox!.y - topHour!.y)).toBeLessThan(2);
  const deleted = await context.request.delete(`/api/events/${first.id}`, { data: { scope: "following" } });
  expect(deleted.status()).toBe(200);
  await close(context);
});

test("schedule writes are owner-only and refused on frozen pages", async ({ browser }) => {
  const viewer = await signedIn(browser, "viewer", clientIp("schedule", 126));
  const body = {
    title: "Not mine",
    date: dateFromToday(2),
    time: "18:00",
    tz: "UTC",
    durationMin: 60,
    platform: "twitch",
    url: "https://twitch.tv/x",
  };
  expect((await viewer.request.post("/api/events", { data: body })).status()).toBe(403);
  const frozen = await signedIn(browser, "frozenowner", clientIp("schedule", 127));
  expect((await frozen.request.post("/api/events", { data: body })).status()).toBe(423);
  await close(viewer);
  await close(frozen);
});

test("the schedule form keeps edits after a failed save and warns about linked overlapping streams", async ({
  browser,
}) => {
  const context = await signedIn(browser, "featureowner", clientIp("schedule", 125));
  // New coverage cases own 203.0.113.80–99.
  await context.setExtraHTTPHeaders({ Origin: origin, "CF-Connecting-IP": "203.0.113.80" });
  const page = await newPage(context);
  let createdId: string | null = null;
  try {
    await page.goto("/@feature_host?view=schedule");
    const range: string = `from=${Date.now() - 86_400_000}&to=${Date.now() + 7 * 86_400_000}`;
    const listed = (await (await context.request.get(`/api/streamers/feature_host/events?${range}`)).json()) as {
      events: { title: string; startsAt: number }[];
    };
    const seeded = listed.events.find((event) => event.title === "Mic shootout");
    expect(seeded).toBeDefined();
    const instant = new Date(seeded!.startsAt).toISOString();
    await page.locator(".sched-hero").getByRole("button", { name: "Mic shootout" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Edit", exact: true }).click();
    const linkedEdit = page.getByRole("dialog", { name: "Edit stream" });
    await expect(linkedEdit.getByRole("button", { name: "Remove Mic shootout" })).toBeVisible();
    await linkedEdit.getByRole("button", { name: /Linked topics/ }).click();
    await expect(
      linkedEdit.getByRole("group", { name: "Linked topics" }).getByRole("button", { name: "Mic shootout" }),
    ).toHaveAttribute("aria-pressed", "true");
    await linkedEdit.getByRole("button", { name: "Back", exact: true }).click();
    await page.keyboard.press("Escape");
    await page
      .locator(".sched-upcoming")
      .getByRole("button", { name: /Variety night/ })
      .click();
    await page.getByRole("dialog").getByRole("button", { name: "Edit", exact: true }).click();
    await expect(linkedEdit.getByLabel("Ends on (optional)")).not.toHaveValue("");
    await linkedEdit.getByRole("button", { name: "Back", exact: true }).click();
    await page.keyboard.press("Escape");
    await page.locator("main").getByRole("button", { name: "Schedule a stream", exact: true }).click();
    const form = page.getByRole("dialog", { name: "Schedule a stream" });
    await form.getByLabel("Title").fill("Coverage studio rehearsal");
    await form.getByLabel("Date").fill(instant.slice(0, 10));
    await form.getByLabel("Start time").fill(instant.slice(11, 16));
    await form.getByRole("combobox", { name: /^Time zone/ }).click();
    await page.getByRole("option", { name: "Europe/London", exact: true }).click();
    await form.getByRole("combobox", { name: /^Time zone/ }).click();
    await page.getByRole("option", { name: /^UTC/ }).click();
    await expect(form.locator(".overlap-warn")).toContainText("Overlaps “Mic shootout”");
    await form.getByRole("combobox", { name: /^Duration/ }).click();
    await page.getByRole("option", { name: "30 min", exact: true }).click();
    await form.getByLabel("Repeat weekly").check();
    const days = form.getByRole("group", { name: "Repeat on" });
    const selected = days.getByRole("button", { pressed: true });
    await expect(selected).toHaveCount(1);
    await selected.click();
    await expect(days.getByRole("button", { pressed: true })).toHaveCount(0);
    await days.getByRole("button").first().click();
    await form.getByLabel("Ends on (optional)").fill(dateFromToday(14));
    await form.getByLabel("Ends on (optional)").fill("");
    await form.getByLabel("Repeat weekly").uncheck();
    await expect(days).toBeHidden();
    const picker = form.getByRole("button", { name: /Linked topics/ });
    await expect(picker).toHaveAttribute("aria-expanded", "false");
    await picker.click();
    const search = form.getByRole("searchbox", { name: "Search topics" });
    await search.fill("no-such-topic");
    await expect(form.getByText("No topics match your search.")).toBeVisible();
    await search.fill("MIC");
    const topic = form.getByRole("group", { name: "Linked topics" }).getByRole("button", { name: "Mic shootout" });
    await topic.click();
    await expect(topic).toHaveAttribute("aria-pressed", "true");
    await topic.click();
    await expect(topic).toHaveAttribute("aria-pressed", "false");
    await topic.click();
    await picker.click();
    await expect(form.getByRole("button", { name: "Remove Mic shootout" })).toBeVisible();
    await form.getByRole("combobox", { name: /^Platform/ }).click();
    await page.getByRole("option", { name: "Other", exact: true }).click();
    await expect(form.getByLabel("Channel URL")).toHaveValue("");
    await form.getByLabel("Channel URL").fill("https://studio.example.test/live");
    await form.getByRole("combobox", { name: /^Platform/ }).click();
    await page.getByRole("option", { name: "Kick", exact: true }).click();
    await expect(form.getByLabel("Channel URL")).toHaveValue("https://studio.example.test/live");
    await form.getByLabel("Notes (optional)").fill("Bring headphones and a microphone.");
    await page.route(
      "**/api/events",
      (route) =>
        route.fulfill({
          status: 503,
          json: { error: "The request failed. Please try again." },
        }),
      { times: 1 },
    );
    await form.getByRole("button", { name: "Save", exact: true }).click();
    await expect(form.getByRole("alert")).toHaveText("The request failed. Please try again.");
    await expect(form.getByLabel("Notes (optional)")).toHaveValue("Bring headphones and a microphone.");
    const saving = page.waitForResponse(
      (response) => response.url().endsWith("/api/events") && response.request().method() === "POST",
    );
    await form.getByRole("button", { name: "Save", exact: true }).click();
    const response = await saving;
    expect(response.status()).toBe(200);
    createdId = ((await response.json()) as { event: { id: string } }).event.id;
    await expect(form).toBeHidden();
    await page.locator(".sched-row, .sched-hero").getByRole("button", { name: "Coverage studio rehearsal" }).click();
    const event = page.getByRole("dialog", { name: "Coverage studio rehearsal" });
    await expect(event).toContainText("Bring headphones and a microphone.");
    await expect(event.getByRole("link", { name: "Mic shootout" })).toBeVisible();
    await event.getByRole("button", { name: "Delete", exact: true }).click();
    const deletion = page.getByRole("dialog", { name: "Delete this stream?" });
    await page.route(
      "**/api/events/*",
      (route) =>
        route.fulfill({
          status: 503,
          json: { error: "The request failed. Please try again." },
        }),
      { times: 1 },
    );
    await deletion.getByRole("button", { name: "Delete stream" }).click();
    await expect(deletion.getByRole("alert")).toHaveText("The request failed. Please try again.");
    await deletion.getByRole("button", { name: "Delete stream" }).click();
    await expect(deletion).toBeHidden();
    await expect(page.getByRole("button", { name: "Coverage studio rehearsal" })).toHaveCount(0);
  } finally {
    if (createdId) await runSql("schedule-draft-cleanup", [`DELETE FROM stream_events WHERE id='${createdId}';`]);
    await close(context);
  }
});

test("the owner can retry, change and remove a past stream's replay", async ({ browser }) => {
  const context = await signedIn(browser, "featureowner", clientIp("schedule", 128));
  await context.setExtraHTTPHeaders({ Origin: origin, "CF-Connecting-IP": "203.0.113.81" });
  const page = await newPage(context);
  try {
    await page.goto("/@feature_host?view=schedule");
    const open = async (): Promise<void> => {
      await page.locator(".sched-past").getByRole("button", { name: "Desk setup Q&A" }).click();
    };
    await open();
    const event = page.getByRole("dialog", { name: "Desk setup Q&A" });
    await expect(event.getByRole("link", { name: "Watch replay" })).toHaveAttribute(
      "href",
      "https://twitch.tv/videos/1",
    );
    await expect(event.getByRole("button", { name: "Add to calendar" })).toHaveCount(0);
    await event.getByRole("button", { name: "Change replay link" }).click();
    const replay = page.getByRole("dialog", { name: "Add replay link" });
    await replay.getByLabel("Replay URL").fill("https://twitch.tv/videos/749");
    await page.route(
      "**/api/events/*",
      (route) =>
        route.fulfill({
          status: 503,
          json: { error: "The request failed. Please try again." },
        }),
      { times: 1 },
    );
    await replay.getByRole("button", { name: "Save replay link" }).click();
    await expect(replay.getByRole("alert")).toHaveText("The request failed. Please try again.");
    await expect(replay.getByLabel("Replay URL")).toHaveValue("https://twitch.tv/videos/749");
    await replay.getByRole("button", { name: "Save replay link" }).click();
    await expect(replay).toBeHidden();
    await open();
    await expect(event.getByRole("link", { name: "Watch replay" })).toHaveAttribute(
      "href",
      "https://twitch.tv/videos/749",
    );
    await event.getByRole("button", { name: "Change replay link" }).click();
    await replay.getByLabel("Replay URL").fill("");
    await replay.getByRole("button", { name: "Save replay link" }).click();
    await expect(replay).toBeHidden();
    await open();
    await expect(event).toContainText("No replay for this stream.");
    await expect(event.getByRole("link", { name: "Watch replay" })).toHaveCount(0);
    await event.getByRole("button", { name: "Add replay link" }).click();
    await expect(replay.getByLabel("Replay URL")).toHaveValue("");
    await replay.getByLabel("Replay URL").fill("https://twitch.tv/videos/1");
    await replay.getByRole("button", { name: "Save replay link" }).click();
    await expect(replay).toBeHidden();
    await open();
    await expect(event.getByRole("link", { name: "Watch replay" })).toHaveAttribute(
      "href",
      "https://twitch.tv/videos/1",
    );
    await page.keyboard.press("Escape");
  } finally {
    await runSql("schedule-replay-cleanup", [
      "UPDATE stream_events SET vod_url='https://twitch.tv/videos/1' WHERE streamer_id=(SELECT id FROM streamers WHERE handle='feature_host') AND title='Desk setup Q&A';",
    ]);
    await close(context);
  }
});

test("the next stream shows its picture and category, with the calendar as the main action", async ({ page }) => {
  const thumbnail = "https://i.ytimg.com/vi/mic-shootout/maxresdefault.jpg";
  const cover = "https://static-cdn.jtvnw.net/ttv-boxart/509658-144x192.jpg";
  const sources = (platform: string, id: string, url: string, category: string, image: string): string =>
    `INSERT INTO stream_event_sources(streamer_id,platform,external_id,event_id,url,category,image_url,read_at) SELECT streamer_id,'${platform}','${id}',id,'${url}',${category},'${image}',${Date.now()} FROM stream_events WHERE title='Mic shootout';`;
  await runSql("schedule-pictures", [
    sources("youtube", "mic-shootout", "https://www.youtube.com/watch?v=mic-shootout", "NULL", thumbnail),
    sources("twitch", "mic-shootout-segment", "https://www.twitch.tv/feature_host", "'Just Chatting'", cover),
  ]);
  try {
    await page.goto("/@feature_host?view=schedule");
    const hero = page.locator(".sched-hero");
    await expect(hero).toHaveClass(/has-picture/);
    await expect(hero.locator(".sched-picture.thumbnail img")).toHaveAttribute(
      "src",
      /^\/images\/stream\/[0-9a-f-]{36}\/youtube$/,
    );
    await expect(hero.locator(".sched-category")).toHaveText("Just Chatting");
    await expect(hero.locator(".sched-category img")).toHaveAttribute("src", /\/twitch$/);
    // Before the stream starts, the calendar is the gold, first action.
    const first = hero.locator(".sched-actions > *").first();
    await expect(first).toHaveText(/Add to calendar/);
    await expect(first).toHaveClass(/gold/);
  } finally {
    await runSql("schedule-pictures-cleanup", [
      "DELETE FROM stream_event_sources WHERE external_id IN ('mic-shootout','mic-shootout-segment');",
    ]);
  }
});
