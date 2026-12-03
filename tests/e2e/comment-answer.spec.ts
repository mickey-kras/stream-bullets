import { randomUUID } from "node:crypto";
import { close, expect, newPage, test } from "./coverage";
import { accounts, runSql, signedIn } from "./fixtures";
import { clientIp } from "./client-ips";

test("the page owner replies to a comment two times during a stream, and every reader sees each time range with its links", async ({
  browser,
}) => {
  const users = await accounts();
  const entryId: string = randomUUID();
  const commentId: string = randomUUID();
  const eventId: string = randomUUID();
  const sessionId: string = randomUUID();
  const now: number = Date.now();
  // The stream is live on YouTube for 30 minutes and on Twitch for 40 minutes: a scheduled stream with a source for
  // each platform, and a live session with an open interval for each.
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
  await runSql("comment-answer", [
    `INSERT INTO entries(id,streamer_id,author_id,kind,title,body,category,created_at) SELECT '${entryId}',id,'${users.viewer.id}','topic','Answered questions','Ask during the stream.','Just chatting',${now} FROM streamers WHERE handle='test_host';`,
    `INSERT INTO entry_comments(id,entry_id,author_id,text,created_at) VALUES ('${commentId}','${entryId}','${users.viewer.id}','Which game is next?',${now});`,
    `INSERT INTO stream_events(id,streamer_id,title,starts_at,duration_min,platform,url,tz,created_at,updated_at) SELECT '${eventId}',id,'Answer stream',${now - 30 * 60_000},120,'youtube','https://www.youtube.com/watch?v=answer1','UTC',${now},${now} FROM streamers WHERE handle='test_host';`,
    `INSERT INTO stream_event_sources(streamer_id,platform,external_id,event_id,url,read_at) SELECT id,'twitch','answer-twitch','${eventId}','https://www.twitch.tv/answer_host',${now} FROM streamers WHERE handle='test_host';`,
    `INSERT INTO stream_sessions(id,streamer_id,status,started_at,started_by,event_id,title,summary,timeline,created_at,updated_at) SELECT '${sessionId}',id,'live',${now - 40 * 60_000},'twitch','${eventId}','Answer stream','{}','${timeline}',${now},${now} FROM streamers WHERE handle='test_host';`,
  ]);
  const owner = await signedIn(browser, "owner", clientIp("comment-answer", 20));
  const viewer = await signedIn(browser, "viewer", clientIp("comment-answer", 21));
  try {
    const ownerPage = await newPage(owner);
    await ownerPage.goto(`/@test_host?view=topics&entry=${entryId}`);
    const comment = ownerPage.locator(`#cm-${commentId}`);
    const youtube = /^https:\/\/www\.youtube\.com\/watch\?v=answer1&t=18\d\ds$/;
    await comment.getByRole("button", { name: "Start replying" }).click();
    // The exact time of the start: 30 minutes into the stream on YouTube.
    await expect(comment.getByRole("link", { name: /^Replying on stream now: Answer stream/ })).toHaveAttribute(
      "href",
      youtube,
    );
    await expect(comment.locator("[data-answer-range]")).toHaveText(/^from 0:30:\d\d$/);
    // One link for each platform where the stream is live: YouTube first, then Twitch. Twitch takes no time code
    // on a channel address.
    const watch = comment.locator(".comment-answer-links a");
    await expect(watch).toHaveText(["YouTube", "Twitch"]);
    await expect(watch.nth(0)).toHaveAttribute("href", youtube);
    await expect(watch.nth(1)).toHaveAttribute("href", "https://www.twitch.tv/answer_host");
    await comment.getByRole("button", { name: "End replying" }).click();
    const link = comment.getByRole("link", { name: /^Answered on stream: Answer stream/ });
    await expect(link).toHaveAttribute("href", youtube);
    await comment.getByLabel("Start time code in seconds").fill("90");
    await comment.getByLabel("End time code in seconds").fill("150");
    await comment.getByRole("button", { name: "Save", exact: true }).click();
    await expect(link).toHaveAttribute("href", "https://www.youtube.com/watch?v=answer1&t=90s");
    await expect(comment.locator("[data-answer-range]")).toHaveText("0:01:30–0:02:30");

    // A second reply adds a time range, and the first one stays.
    await comment.getByRole("button", { name: "Start replying again" }).click();
    await expect(comment.getByRole("link", { name: /^Replying on stream now: Answer stream/ })).toBeVisible();
    await expect(link).toBeVisible();
    await expect(comment.getByRole("button", { name: "Start replying again" })).toHaveCount(0);
    await comment.getByRole("button", { name: "End replying" }).click();
    const ranges = comment.locator("[data-answer-range]");
    await expect(ranges).toHaveText(["0:01:30–0:02:30", /^0:30:\d\d–0:30:\d\d$/]);
    await expect(comment.getByRole("link", { name: /^Answered on stream: Answer stream/ })).toHaveCount(1);
    await expect(watch).toHaveText(["YouTube", "Twitch", "YouTube", "Twitch"]);

    // The author of the comment sees each range with its links, and no control.
    const page = await newPage(viewer);
    await page.goto(`/@test_host?view=topics&entry=${entryId}`);
    const seen = page.locator(`#cm-${commentId}`);
    await expect(seen.getByRole("link", { name: /^Answered on stream: Answer stream/ })).toHaveAttribute(
      "href",
      "https://www.youtube.com/watch?v=answer1&t=90s",
    );
    await expect(seen.locator("[data-answer-range]")).toHaveText(["0:01:30–0:02:30", /^0:30:\d\d–0:30:\d\d$/]);
    await expect(seen.locator(".comment-answer-links a")).toHaveText(["YouTube", "Twitch", "YouTube", "Twitch"]);
    await expect(seen.locator(".comment-answer-links a").nth(2)).toHaveAttribute("href", youtube);
    await expect(seen.getByRole("button", { name: /Start replying/ })).toHaveCount(0);
    await expect(seen.getByRole("button", { name: "Remove the answered mark" })).toHaveCount(0);
    await expect(seen.getByRole("button", { name: "Remove this time range" })).toHaveCount(0);

    // A new time code of one range reaches an open discussion with a refresh, without a page reload.
    const forms = comment.locator("form.comment-answer-time");
    await expect(forms).toHaveCount(2);
    await forms.nth(1).getByLabel("Start time code in seconds").fill("120");
    await forms.nth(1).getByLabel("End time code in seconds").fill("130");
    await forms.nth(1).getByRole("button", { name: "Save", exact: true }).click();
    // The ranges stay in the order of their replies.
    await expect(ranges).toHaveText(["0:01:30–0:02:30", "0:02:00–0:02:10"]);
    await expect(watch.nth(2)).toHaveAttribute("href", "https://www.youtube.com/watch?v=answer1&t=120s");
    await page.getByRole("button", { name: "Refresh comments" }).click();
    await expect(seen.locator("[data-answer-range]")).toHaveText(["0:01:30–0:02:30", "0:02:00–0:02:10"]);

    // The owner removes one range, then the mark.
    await forms.nth(0).getByRole("button", { name: "Remove this time range" }).click();
    await expect(ranges).toHaveText(["0:02:00–0:02:10"]);
    await expect(link).toHaveAttribute("href", "https://www.youtube.com/watch?v=answer1&t=120s");
    await expect(comment.getByRole("button", { name: "Remove this time range" })).toHaveCount(0);
    await comment.getByRole("button", { name: "Remove the answered mark" }).click();
    await expect(comment.getByRole("button", { name: "Start replying", exact: true })).toBeVisible();
    await page.reload();
    await expect(page.locator(`#cm-${commentId}`).getByText(/Answered/)).toHaveCount(0);
  } finally {
    await close(owner);
    await close(viewer);
    // A live stream on the page changes what the later tests of the page see.
    await runSql("comment-answer-cleanup", [
      `DELETE FROM stream_sessions WHERE id='${sessionId}';`,
      `DELETE FROM stream_event_sources WHERE event_id='${eventId}';`,
      `DELETE FROM stream_events WHERE id='${eventId}';`,
    ]);
  }
});
