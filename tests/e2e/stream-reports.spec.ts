import { newPage, close, test, expect } from "./coverage";
import { runSql } from "./fixtures";
import { shots, signedIn } from "./live-helpers";
import { clientIp } from "./client-ips";
import { FEATURE_HOST } from "./grid-helpers";

// The Reports section of Streamer tools: the owner reads the report of a stream, downloads it, and deletes one.
const READ_IP = clientIp("stream-reports", 73);
const PHONE_IP = clientIp("stream-reports", 74);
const PDF_IP = clientIp("stream-reports", 59);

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

// Direct tips of the tip ledger: a supporter name and a message that no report may show.
const TIPPER = "Quentin Tipname";
const TIP_MESSAGE = "a message for the alert only";

function tip(
  service: "kofi" | "bmc",
  id: string,
  kind: "tip" | "refund",
  amount: number,
  currency: string,
  fee: number | null,
  at: number,
): string {
  const person: string = kind === "tip" ? `'${TIPPER}','${TIP_MESSAGE}'` : "NULL,NULL";
  return `INSERT INTO tip_ledger (streamer_id,service,external_id,kind,amount,currency,fee,supporter_name,message,occurred_at,created_at)
    SELECT id,'${service}','${id}','${kind}',${amount},'${currency}',${fee ?? "NULL"},${person},${at},${at} FROM streamers WHERE handle='feature_host';`;
}

const cleanup: string[] = [
  `DELETE FROM stream_sessions WHERE id IN ('${ids.newer}','${ids.older}','${ids.live}');`,
  `DELETE FROM tip_ledger WHERE streamer_id=${FEATURE_HOST} AND external_id LIKE 'e2e-report-%';`,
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
    // Boss rush: two US dollar tips with a fee, one euro tip without a fee, and a refund after the stream.
    tip("bmc", "e2e-report-b1", "tip", 10_000_000, "USD", 500_000, start + 10 * MINUTE),
    tip("kofi", "e2e-report-k1", "tip", 7_500_000, "EUR", null, start + 20 * MINUTE),
    tip("bmc", "e2e-report-b2", "tip", 5_000_000, "USD", 250_000, start + 30 * MINUTE),
    tip("bmc", "e2e-report-b2", "refund", 5_000_000, "USD", null, Date.now()),
    // A tip before the stream does not count.
    tip("bmc", "e2e-report-b3", "tip", 99_000_000, "USD", 1_000_000, start - MINUTE),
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
  // Direct tips: one row for each currency, apart from the support of the platforms, without names.
  const tips = page.getByRole("region", { name: "Direct tips" });
  const table = tips.getByRole("table", { name: "Direct tips for each currency" });
  // Each row has the currency, then the tips, the fees, the refunds, and the net amount.
  const cells = (currency: string) =>
    table.getByRole("row", { name: new RegExp(`^${currency}`, "u") }).locator("th, td");
  await expect(cells("EUR")).toContainText(["EUR1 tip", "€7.50", "Not reported", "€0.00", "€7.50"]);
  await expect(cells("USD")).toContainText(["USD2 tips", "$15.00", "-$0.75", "-$5.001 refund", "$9.25"]);
  await expect(tips).toContainText("Fees show only where the tip service reports them.");
  await expect(tips).toContainText("The tip service pays out the tips and handles disputes.");
  await expect(tips).not.toContainText(TIPPER);
  await expect(support).not.toContainText("$15.00");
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
  const text: string = await csv.text();
  expect(text).toContain("totals,twitch,chat_messages");
  // The CSV has the numbers of the Direct tips part, and no name or message.
  for (const [metric, value, currency] of [
    ["tip_count", "2", "USD"],
    ["tips", "15.00", "USD"],
    ["fees", "0.75", "USD"],
    ["refund_count", "1", "USD"],
    ["refunds", "5.00", "USD"],
    ["net", "9.25", "USD"],
    ["tips", "7.50", "EUR"],
    ["fees", "", "EUR"],
    ["net", "7.50", "EUR"],
  ])
    expect(text).toMatch(
      new RegExp(`\\r\\ndirect_tips,page,${metric},[^,]+,[^,]+,${value.replace(".", "\\.")},${currency},`, "u"),
    );
  expect(text).not.toContain(TIPPER);
  expect(text).not.toContain(TIP_MESSAGE);
  // Delete asks first, then the next report shows.
  await page.getByRole("button", { name: "Delete report" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete this report?" });
  await dialog.getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText("Report deleted.", { exact: true })).toBeVisible();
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
  // Each row of the direct tips stacks: the net amount shows without a scroll.
  const net = page.getByRole("region", { name: "Direct tips" }).locator(".report-net").last();
  await expect(net).toContainText("$9.25");
  const box = await net.boundingBox();
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390);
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
  // A live report has no PDF: its counts can still change.
  await expect(page.getByRole("button", { name: "Download PDF" })).toBeDisabled();
  const print = await newPage(owner);
  await print.goto(`/tools/reports/${ids.live}/print`);
  await expect(print.getByText("This stream is live. The PDF is available after the stream ends.")).toBeVisible();
  await expect(print.getByRole("button", { name: "Print or save as PDF" })).toHaveCount(0);
  await close(print);
  // The recorder writes a checkpoint, then the end of the stream.
  const endedAt: number = Date.now();
  await runSql("stream-reports-live-end", [
    `UPDATE stream_sessions SET status='ended', ended_at=${endedAt}, ended_by='provider', summary='${summary(liveStart, endedAt, "Live now", 25)}' WHERE id='${ids.live}';`,
  ]);
  await page.clock.runFor(60_001);
  await expect(audience).toContainText("Twitch 25");
  await expect(page.getByRole("button", { name: "Delete report" })).toBeEnabled();
  await expect(page.getByRole("link", { name: "Download PDF" })).toBeVisible();
  await expect(page.getByText("This stream is live. Its counts update every few minutes.")).toHaveCount(0);
  await close(owner);
});

test("Download PDF opens the print page of the report, and the browser saves it as a PDF", async ({ browser }) => {
  const owner = await signedIn(browser, "featureowner", PDF_IP);
  // The print window of a real browser waits for the owner: the test counts the calls of the page instead.
  await owner.addInitScript((): void => {
    const counted = window as unknown as { printed: number };
    counted.printed = 0;
    window.print = (): void => {
      counted.printed += 1;
    };
  });
  const page = await newPage(owner);
  await page.goto("/tools?view=reports");
  const pdf = page.getByRole("link", { name: "Download PDF" });
  await expect(pdf).toHaveAttribute("href", `/tools/reports/${ids.newer}/print`);
  await expect(pdf).toHaveAttribute("target", "_blank");
  const [print] = await Promise.all([owner.waitForEvent("page"), pdf.click()]);
  await expect(print.getByRole("heading", { level: 1 })).toHaveText("Boss rush");
  await expect(print.getByRole("region", { name: "Audience" })).toContainText("1,334");
  await expect(print.getByRole("region", { name: "Polls" })).toContainText("Which boss first?");
  await expect(print.getByRole("region", { name: "Direct tips" })).toContainText("$9.25");
  await expect(print.getByRole("region", { name: "Direct tips" })).not.toContainText(TIPPER);
  await expect(print.getByRole("region", { name: "Timeline" })).toContainText("Stream ended.");
  await expect(print.getByText("Length: 1 h 30 min")).toBeVisible();
  // The time of the stream names its time zone.
  await expect(print.locator("header p").nth(1)).toContainText(/UTC|GMT/u);
  // On screen the page scrolls inside the window, as the body of the app does not.
  const main = print.locator("main.report-print");
  await main.evaluate((element: Element): void => element.scrollTo(0, element.scrollHeight));
  await expect(print.getByRole("region", { name: "Timeline" })).toBeInViewport();
  // The print window opens one time, and its title names the PDF file.
  await expect.poll(() => print.evaluate((): number => (window as unknown as { printed: number }).printed)).toBe(1);
  await expect(print).toHaveTitle("Boss rush · Stream report");
  // On paper: no buttons, dark text on white.
  await print.emulateMedia({ media: "print" });
  await expect(print.getByRole("button", { name: "Print or save as PDF" })).toBeHidden();
  const colors: string[] = await print.evaluate((): string[] => [
    getComputedStyle(document.body).backgroundColor,
    getComputedStyle(document.querySelector(".report-print-title") as Element).color,
  ]);
  expect(colors).toEqual(["rgb(255, 255, 255)", "rgb(0, 0, 0)"]);
  // Chromium writes the PDF, as the print window does.
  const file: Buffer = await print.pdf({ format: "A4", ...(shots ? { path: `${shots}/report.pdf` } : {}) });
  expect(file.subarray(0, 5).toString()).toBe("%PDF-");
  // The report flows over more than one page: the window height of the app does not cut it.
  expect(file.toString("latin1").match(/\/Type\s*\/Page[^s]/gu)?.length ?? 0).toBeGreaterThan(1);
  // A report that does not exist, or that the owner deleted, has no page.
  await print.goto("/tools/reports/7a000000-0000-4000-8000-0000000000ff/print");
  await expect(print.getByRole("alert")).toContainText("Cannot load the report");
  await close(owner);
});
