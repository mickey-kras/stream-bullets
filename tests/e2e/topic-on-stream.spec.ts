import { createHash, randomUUID } from "node:crypto";
import type { Locator } from "@playwright/test";
import { close, expect, newPage, test, type Page } from "./coverage";
import { accounts, runSql } from "./fixtures";
import { signedIn, shots } from "./live-helpers";
import { clientIp } from "./client-ips";
import { CHARACTERS_CELL, POLL_CELL, defaultLayers, layersSql, selectLayer } from "./grid-helpers";

// A topic on stream steps through its comments. The time ranges of the replies start and end by themselves on a
// live stream, and each reader of the page sees them.
const OWNER_IP = clientIp("topic-on-stream", 83);
const OBS_IP = clientIp("topic-on-stream", 84);
const VIEWER_IP = clientIp("topic-on-stream", 85);

const TOPIC: string = randomUUID();
const COMMENTS: readonly string[] = [randomUUID(), randomUUID(), randomUUID()];
const EVENT: string = randomUUID();
const SESSION: string = randomUUID();
const RUSSIAN = "Когда будет следующий стрим с музыкой?";
const ENGLISH = "When is the next stream with music?";

const cleanup: string[] = [
  `DELETE FROM stream_sessions WHERE id='${SESSION}';`,
  `DELETE FROM stream_event_sources WHERE event_id='${EVENT}';`,
  `DELETE FROM stream_events WHERE id='${EVENT}';`,
  `DELETE FROM entries WHERE id='${TOPIC}';`,
  defaultLayers,
];

/** The stream is live on YouTube for 30 minutes and on Twitch for 40 minutes, as a session with its scheduled stream. */
function liveStream(now: number): string[] {
  const timeline: string = JSON.stringify({
    v: 1,
    bucketMs: 300_000,
    start: now - 40 * 60_000,
    chat: {},
    support: {},
    votes: [],
    intervals: [
      { platform: "twitch", from: now - 40 * 60_000, to: now, endedBy: "provider" },
      { platform: "youtube", from: now - 30 * 60_000, to: now, endedBy: "provider" },
    ],
    gaps: [],
    markers: [],
  });
  return [
    `INSERT INTO stream_events(id,streamer_id,title,starts_at,duration_min,platform,url,tz,created_at,updated_at) SELECT '${EVENT}',id,'Question night',${now - 30 * 60_000},120,'youtube','https://www.youtube.com/watch?v=topic1','UTC',${now},${now} FROM streamers WHERE handle='feature_host';`,
    `INSERT INTO stream_event_sources(streamer_id,platform,external_id,event_id,url,read_at) SELECT id,'twitch','topic-twitch','${EVENT}','https://www.twitch.tv/topic_host',${now} FROM streamers WHERE handle='feature_host';`,
    `INSERT INTO stream_sessions(id,streamer_id,status,started_at,started_by,event_id,title,summary,timeline,created_at,updated_at) SELECT '${SESSION}',id,'live',${now - 40 * 60_000},'twitch','${EVENT}','Question night','{}','${timeline}',${now},${now} FROM streamers WHERE handle='feature_host';`,
  ];
}

test.afterAll(async () => {
  await runSql("topic-on-stream-cleanup", cleanup);
});

async function shot(target: Page | Locator, name: string): Promise<void> {
  if (shots) await target.screenshot({ path: `${shots}/${name}.png` });
}

test("the owner steps through the comments of a topic on a live stream, and each reader sees when each one had its answer", async ({
  browser,
}) => {
  // One stream from its start to its end: more steps than the time of a short test.
  test.setTimeout(90_000);
  const users = await accounts();
  const now: number = Date.now();
  const hash: string = createHash("sha256").update(RUSSIAN).digest("hex");
  const comment = (index: number, text: string): string =>
    `INSERT INTO entry_comments(id,entry_id,author_id,text,created_at) VALUES ('${COMMENTS[index]}','${TOPIC}','${users.viewer.id}','${text}',${now + index});`;
  await runSql("topic-on-stream", [
    ...cleanup,
    `INSERT INTO entries(id,streamer_id,author_id,kind,title,body,category,options,created_at,revealed) SELECT '${TOPIC}',id,'${users.viewer.id}','topic','Friday questions','Ask before the stream.','','[]',${now + 120_000},0 FROM streamers WHERE handle='feature_host';`,
    comment(0, RUSSIAN),
    comment(1, "Which game is next?"),
    comment(2, "Play something on the guitar, please."),
    `INSERT INTO comment_translations(comment_id,locale,source_hash,text,created_at) VALUES ('${COMMENTS[0]}','en','${hash}','${ENGLISH}',${now});`,
    ...liveStream(now),
    layersSql({ cells: { horizontal: { poll: POLL_CELL, topic: CHARACTERS_CELL } } }),
    `DELETE FROM app_rate_limits WHERE key LIKE '%'||(SELECT owner_id FROM streamers WHERE handle='feature_host');`,
  ]);
  const owner = await signedIn(browser, "featureowner", OWNER_IP);
  const viewer = await signedIn(browser, "viewer", VIEWER_IP);
  try {
    const obs = await newPage(browser, {
      viewport: { width: 1920, height: 1080 },
      deviceScaleFactor: shots ? 2 : 1,
      extraHTTPHeaders: { "CF-Connecting-IP": `192.0.2.${OBS_IP}` },
    });
    await obs.goto("/@feature_host/overlay");
    const obsCard = obs.locator('.ov-layer[data-layer="topic"] [data-overlay-source="topic"]');
    await expect(obsCard).toHaveCount(0);

    const page = await newPage(owner, { deviceScaleFactor: shots ? 2 : 1 });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto("/tools?view=live");
    const panel = await selectLayer(page, "topic");
    const card = panel.locator("[data-live-card]");
    const eye = panel.locator("[data-props-show]");
    await expect(card).toHaveCount(0);

    // The topic goes on stream: its time range starts by itself, and the card shows the topic.
    await panel.getByRole("combobox", { name: "Topic", exact: true }).click();
    await page.getByRole("option", { name: "Friday questions", exact: true }).click();
    await expect(card).toHaveAttribute("data-live-card", "replying");
    await expect(card.locator("[data-card-title]")).toHaveText("Topic");
    await expect(card.getByRole("button", { name: "Stop replying" })).toBeVisible();
    await expect(obsCard.locator("h1")).toHaveText("Friday questions");
    await expect(card.getByRole("button", { name: "Previous comment" })).toBeDisabled();

    // Each reader sees that the topic is on stream now, with a button for each platform: YouTube, then Twitch.
    const reader = await newPage(viewer, { deviceScaleFactor: shots ? 2 : 1 });
    await reader.setViewportSize({ width: 1100, height: 900 });
    await reader.goto(`/@feature_host?view=topics&entry=${TOPIC}`);
    const line = reader.locator("[data-topic-on-stream]");
    await expect(line).toHaveAttribute("data-topic-on-stream", "live");
    await expect(line.getByRole("region", { name: "On stream now" })).toContainText("Question night");
    await expect(line.locator("[data-answer-range]")).toHaveText(/^from 0:30:\d\d$/);
    await expect(line.locator("a.answer-watch")).toHaveText(["YouTube", "Twitch"]);
    await expect(line.locator("a.answer-watch").nth(0)).toHaveAttribute(
      "href",
      /^https:\/\/www\.youtube\.com\/watch\?v=topic1&t=18\d\ds$/,
    );

    // The first comment, the oldest. The studio and the overlay show the original.
    await card.getByRole("button", { name: "Next comment" }).click();
    await expect(card.locator("[data-card-title]")).toHaveText("Comment 1 of 3");
    await expect(card.locator("[data-card-comment]")).toContainText(RUSSIAN);
    await expect(card.locator("[data-card-text-box]")).toContainText("From viewer");
    const obsText = obsCard.locator(".ov-comment-text");
    await expect(obsText).toHaveText(RUSSIAN);
    await expect(obsText).toHaveAttribute("data-comment-text", "original");
    await expect(obsCard.locator(".eyebrow")).toHaveText("Friday questions");
    await expect(obsCard.locator("h1")).toHaveCount(0);
    // The text of a comment is smaller than the title of a topic, which has 56 pixels.
    expect(await obsText.evaluate((node) => Number.parseFloat(getComputedStyle(node).fontSize))).toBe(34);
    await shot(obs.locator('.ov-layer[data-layer="topic"]'), "overlay-comment-original");

    // The translate icon puts the translation on stream, in the language of the owner.
    const translate = card.getByRole("button", { name: "Show the translation on stream" });
    await expect(translate).toHaveAttribute("aria-pressed", "false");
    await translate.click();
    await expect(obsText).toHaveText(ENGLISH);
    await expect(obsText).toHaveAttribute("data-comment-text", "translated");
    await expect(translate).toHaveAttribute("aria-pressed", "true");
    await expect(card.locator("[data-card-comment]")).toContainText(ENGLISH);
    await shot(obs.locator('.ov-layer[data-layer="topic"]'), "overlay-comment-translated");
    await shot(card, "studio-replying");
    await shot(page.locator("[data-composition-editor]"), "studio-replying-wide");

    // "Stop replying" ends the time range of the comment while the card stays on stream.
    await card.getByRole("button", { name: "Stop replying" }).click();
    await expect(card).toHaveAttribute("data-live-card", "answered");
    await expect(obsText).toHaveText(ENGLISH);
    await shot(card, "studio-stopped");
    // "Start replying" adds a second range to the comment.
    await card.getByRole("button", { name: "Start replying" }).click();
    await expect(card).toHaveAttribute("data-live-card", "replying");

    // The next comment ends the range of the first one. A comment without a translation shows as it is.
    await card.getByRole("button", { name: "Next comment" }).click();
    await expect(card.locator("[data-card-title]")).toHaveText("Comment 2 of 3");
    await expect(obsText).toHaveText("Which game is next?");
    await expect(obsText).toHaveAttribute("data-comment-text", "original");
    await reader.reload();
    const firstComment = reader.locator(`#cm-${COMMENTS[0]}`);
    await expect(firstComment.locator("[data-answer-range]")).toHaveText([
      /^0:30:\d\d–0:30:\d\d \(\d+ s\)$/,
      /^0:30:\d\d–0:30:\d\d \(\d+ s\)$/,
    ]);
    await expect(firstComment.getByRole("region", { name: "Answered on stream" })).toHaveCount(1);
    await expect(reader.locator(`#cm-${COMMENTS[1]}`).getByRole("region", { name: "Replying now" })).toContainText(
      "Question night",
    );
    await shot(reader, "viewer-live");

    // The left arrow skips the first comment, which has its answer, and goes back to the topic: the comment ends, the
    // topic goes on.
    await card.getByRole("button", { name: "Previous comment" }).click();
    await expect(card.locator("[data-card-title]")).toHaveText("Topic");
    // "Show answered" is off by default: it would bring the answered comments back to the arrows.
    await expect(panel.getByRole("checkbox", { name: "Show answered topics and comments" })).not.toBeChecked();
    await expect(card).toHaveAttribute("data-live-card", "replying");
    await expect(obsCard.locator("h1")).toHaveText("Friday questions");

    // The eye hides the card, which ends the range of the topic. The page then tells when the topic was on stream.
    await eye.click();
    await expect(eye).toHaveAttribute("aria-pressed", "false");
    await expect(obsCard).toHaveCount(0);
    await reader.reload();
    await expect(line).toHaveAttribute("data-topic-on-stream", "done");
    await expect(line.getByRole("region", { name: "Discussed on stream" })).toContainText("Question night · ");
    await expect(line.locator("[data-answer-range]")).toHaveText(/^0:30:\d\d–0:3\d:\d\d \(.+\)$/);
    await expect(line.locator("a.answer-watch")).toHaveText(["YouTube", "Twitch"]);
    await expect(line.locator("[data-topic-answered]")).toHaveText("2 of 3 comments answered");
    await shot(reader, "viewer-after");

    // Without a live stream, the card shows on the overlay and no time is recorded.
    await runSql("topic-on-stream-offline", cleanup.slice(0, 3));
    await eye.click();
    await expect(card).toHaveAttribute("data-live-card", "notLive");
    await expect(card.locator("[data-card-reply-switch]")).toHaveCount(0);
    await expect(obsCard.locator("h1")).toHaveText("Friday questions");
    await shot(card, "studio-not-live");
    await reader.reload();
    await expect(line.locator("[data-answer-range]")).toHaveCount(1);
    await eye.click();
    await expect(obsCard).toHaveCount(0);
  } finally {
    await close(owner);
    await close(viewer);
  }
});
