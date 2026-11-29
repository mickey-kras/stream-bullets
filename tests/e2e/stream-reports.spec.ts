import { newPage, close, test, expect } from "./coverage";
import { runSql } from "./fixtures";
import { shots, signedIn } from "./live-helpers";
import { clientIp } from "./client-ips";
import { FEATURE_HOST } from "./grid-helpers";

// The Reports section of Streamer tools: the owner reads the report of a stream, downloads it, and deletes one.
const READ_IP = clientIp("stream-reports", 73);
const PHONE_IP = clientIp("stream-reports", 74);

const MINUTE = 60_000;
const start: number = Date.now() - 3 * 60 * MINUTE;
const ids = {
  newer: "7a000000-0000-4000-8000-000000000001",
  older: "7a000000-0000-4000-8000-000000000002",
  live: "7a000000-0000-4000-8000-000000000003",
  poll: "7a000000-0000-4000-8000-0000000000a1",
};

function summary(startedAt: number, endedAt: number | null, title: string, chat = 1234): string {
  return JSON.stringify({
    v: 1,
    startedAt,
    endedAt,
    startedBy: "twitch",
    endedBy: endedAt === null ? null : "provider",
    title,
    platforms: {
      twitch: {
        chatMessages: chat,
        removedMessages: 2,
        peopleInChat: 56,
        atLeast: false,
        contributors: { total: 20, seenBefore: 8 },
        support: { events: { follow: 3, bits: 1 }, amounts: { bits: 500 }, money: {}, anonymous: 0 },
      },
      kick: {
        chatMessages: 100,
        removedMessages: 0,
        peopleInChat: 9,
        atLeast: true,
        contributors: { total: 4, seenBefore: 0 },
        support: null,
      },
    },
    page: { pollVotes: 42, topicsFeatured: 1, authorsCredited: 1 },
    historySince: null,
  });
}

function timeline(startedAt: number, endedAt: number): string {
  return JSON.stringify({
    v: 1,
    bucketMs: 5 * MINUTE,
    start: startedAt,
    chat: { twitch: [1234], kick: [100] },
    support: { twitch: [4], kick: [0] },
    votes: [42],
    intervals: [
      { platform: "twitch", from: startedAt, to: endedAt, endedBy: "provider" },
      { platform: "kick", from: startedAt + 10 * MINUTE, to: endedAt, endedBy: "provider" },
    ],
    gaps: [{ platform: "kick", reason: "outage", from: startedAt + 20 * MINUTE, to: startedAt + 23 * MINUTE }],
    markers: [{ at: startedAt + 30 * MINUTE, kind: "topic" }],
  });
}

function session(id: string, startedAt: number, title: string): string {
  const endedAt: number = startedAt + 90 * MINUTE;
  return `INSERT INTO stream_sessions (id,streamer_id,status,started_at,ended_at,started_by,ended_by,title,summary,timeline,created_at,updated_at)
    SELECT '${id}',id,'ended',${startedAt},${endedAt},'twitch','provider','${title}','${summary(startedAt, endedAt, title)}','${timeline(startedAt, endedAt)}',${startedAt},${endedAt} FROM streamers WHERE handle='feature_host';`;
}

const cleanup: string[] = [
  `DELETE FROM stream_sessions WHERE id IN ('${ids.newer}','${ids.older}','${ids.live}');`,
  `DELETE FROM stream_report_deletions WHERE streamer_id=${FEATURE_HOST} AND started_at IN (${start},${start - 24 * 60 * MINUTE});`,
  `DELETE FROM entries WHERE id='${ids.poll}';`,
];

test.beforeEach(async () => {
  await runSql("stream-reports-reset", [
    ...cleanup,
    session(ids.newer, start, "Boss rush"),
    session(ids.older, start - 24 * 60 * MINUTE, "Homelab night"),
    `INSERT INTO entries(id,streamer_id,author_id,kind,title,body,category,options,created_at,revealed) SELECT '${ids.poll}',id,owner_id,'choice','Which boss first?','','','["Ice","Fire"]',${start},0 FROM streamers WHERE handle='feature_host';`,
    `INSERT INTO stream_session_polls (session_id,entry_id,votes) VALUES ('${ids.newer}','${ids.poll}',42);`,
  ]);
});

test.afterAll(async () => {
  await runSql("stream-reports-cleanup", cleanup);
});

test("the owner reads the newest report, downloads it as CSV, and deletes one", async ({ browser }) => {
  const owner = await signedIn(browser, "featureowner", READ_IP);
  const page = await newPage(owner);
  await page.goto("/tools?view=reports");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Streamer tools");
  await expect(page.getByRole("link", { name: "Reports" })).toHaveAttribute("aria-current", "page");
  const picker = page.getByRole("combobox", { name: /Stream/ });
  await expect(picker).toContainText("Boss rush");
  const audience = page.getByRole("region", { name: "Audience" });
  await expect(audience).toContainText("1,334");
  await expect(audience).toContainText("Twitch 1,234 · Kick 100");
  await expect(audience).toContainText("Estimate");
  await expect(audience).toContainText("At least this many");
  const support = page.getByRole("region", { name: "Support" });
  await expect(support).toContainText("Follows: 3 · Bits: 500");
  await expect(support).toContainText("The Kick connection does not read support events. Reconnect the channel.");
  await expect(page.getByRole("region", { name: "Polls" })).toContainText("Which boss first?");
  const events = page.getByRole("region", { name: "Timeline" });
  await expect(events).toContainText("Stream started on Twitch.");
  await expect(events).toContainText("Kick went live.");
  await expect(events).toContainText("The Kick connection had an error for 3 min.");
  await expect(events).toContainText("A topic went on stream.");
  await expect(events).toContainText("Stream ended.");
  if (shots) {
    await page.setViewportSize({ width: 1280, height: 2000 });
    await page.screenshot({ path: `${shots}/reports-desktop.png` });
  }
  // The CSV link downloads the file of this report.
  const link = page.getByRole("link", { name: "Download CSV" });
  await expect(link).toHaveAttribute("href", `/api/stream-reports/${ids.newer}/csv`);
  const csv = await owner.request.get(`/api/stream-reports/${ids.newer}/csv`);
  expect(csv.headers()["content-type"]).toBe("text/csv; charset=utf-8");
  expect(await csv.text()).toContain("totals,twitch,chat_messages");
  // Delete asks first, then the next report shows.
  await page.getByRole("button", { name: "Delete report" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete this report?" });
  await dialog.getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText("Report deleted.")).toBeVisible();
  await expect(picker).toContainText("Homelab night");
  await page.reload();
  await expect(page.getByRole("combobox", { name: /Stream/ })).toContainText("Homelab night");
  await close(owner);
});

test("the report reads on a phone without a page that scrolls sideways", async ({ browser }) => {
  const owner = await signedIn(browser, "featureowner", PHONE_IP);
  const page = await newPage(owner);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/tools?view=reports");
  await expect(page.getByRole("region", { name: "Audience" })).toContainText("1,334");
  const width = await page.evaluate((): number => document.documentElement.scrollWidth);
  expect(width).toBeLessThanOrEqual(390);
  await expect(page.getByRole("link", { name: "Reports" })).toBeVisible();
  if (shots) {
    await page.setViewportSize({ width: 390, height: 2600 });
    await page.screenshot({ path: `${shots}/reports-phone.png` });
  }
  await close(owner);
});

test("a live report reads its newest checkpoint each minute, and its end", async ({ browser }) => {
  const liveStart: number = Date.now() - 20 * MINUTE;
  await runSql("stream-reports-live", [
    `INSERT INTO stream_sessions (id,streamer_id,status,started_at,started_by,title,summary,timeline,created_at,updated_at)
      SELECT '${ids.live}',id,'live',${liveStart},'twitch','Live now','${summary(liveStart, null, "Live now", 10)}','${timeline(liveStart, liveStart + 20 * MINUTE)}',${liveStart},${liveStart} FROM streamers WHERE handle='feature_host';`,
  ]);
  const owner = await signedIn(browser, "featureowner", READ_IP);
  const page = await newPage(owner);
  await page.clock.install({ time: Date.now() });
  await page.goto("/tools?view=reports");
  const audience = page.getByRole("region", { name: "Audience" });
  await expect(page.getByRole("combobox", { name: /Stream/ })).toContainText("Live now");
  await expect(audience).toContainText("Twitch 10");
  await expect(page.getByRole("button", { name: "Delete report" })).toBeDisabled();
  // The recorder writes a checkpoint, then the end of the stream.
  const endedAt: number = Date.now();
  await runSql("stream-reports-live-end", [
    `UPDATE stream_sessions SET status='ended', ended_at=${endedAt}, ended_by='provider', summary='${summary(liveStart, endedAt, "Live now", 25)}' WHERE id='${ids.live}';`,
  ]);
  await page.clock.runFor(60_001);
  await expect(audience).toContainText("Twitch 25");
  await expect(page.getByRole("button", { name: "Delete report" })).toBeEnabled();
  await expect(page.getByText("This stream is live. Its counts update every few minutes.")).toHaveCount(0);
  await close(owner);
});
